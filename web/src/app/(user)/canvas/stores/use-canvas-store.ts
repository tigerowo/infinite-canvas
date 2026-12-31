import { create } from "zustand";
import { shallow } from "zustand/vanilla/shallow";
import { persist, type PersistStorage } from "zustand/middleware";

import { nanoid } from "nanoid";
import localforage from "localforage";
import { canvasProjects, canvasSummaries, previewStore, readyGenerationHistory } from "@/lib/localforage-storage";
import { pendingAssetKeys, useAssetStore } from "@/stores/use-asset-store";
import { collectImageStorageKeys, deleteImagePreviews } from "@/services/image-storage";
import { mediaLogCopy } from "@/services/api/generation-logs";
import { API_CONNECTION_ERROR } from "@/services/api/request";
import { deleteCanvasProjects, getCanvasProject, listCanvasProjects, renameCanvasProject, saveCanvasProject, syncCanvasProjects, watchCanvasHistory } from "@/services/api/canvas-tasks";
import { fetchSessionConfig } from "@/services/api/user-config";
import { useUserStore } from "@/stores/use-user-store";
import { useCanvasUiStore } from "./use-canvas-ui-store";
import type { CanvasBackgroundMode } from "@/lib/canvas-theme";
import type { CanvasAgentConfig, CanvasAssistantSession, CanvasConnection, CanvasNodeData, CanvasPendingAgentRequest, ViewportTransform } from "../types";

export type CanvasSidePanelState = {
    open: boolean;
    width: number;
};

export const DEFAULT_CANVAS_SIDE_PANEL: CanvasSidePanelState = { open: true, width: 280 };
export const DEFAULT_CANVAS_AGENT_PANEL: CanvasSidePanelState = { open: false, width: 390 };

export type CanvasProject = {
    id: string;
    title: string;
    createdAt: string;
    updatedAt: string;
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    chatSessions: CanvasAssistantSession[];
    activeChatId: string | null;
    agentConfig: CanvasAgentConfig | null;
    autoTitlePending: boolean;
    pendingAgentRequest?: CanvasPendingAgentRequest;
    backgroundMode: CanvasBackgroundMode;
    showImageInfo: boolean;
    viewport: ViewportTransform;
    sidePanel: CanvasSidePanelState;
    agentPanel: CanvasSidePanelState;
};

export type CanvasProjectSummary = Pick<CanvasProject, "id" | "title" | "createdAt" | "updatedAt"> & {
    nodeCount: number;
    connectionCount: number;
};
type LocalSummary = CanvasProjectSummary & { autoTitlePending: boolean; media: { storageKey: string }[] };
type LocalProject = CanvasProject | LocalSummary;
export type CanvasProjectEntry = LocalProject | (CanvasProjectSummary & { cached?: LocalProject });

type CanvasStore = {
    hydrated: boolean;
    projects: CanvasProjectEntry[];
    createProject: (title?: string, options?: { agentConfig?: CanvasAgentConfig; pendingAgentRequest?: CanvasPendingAgentRequest }) => string;
    importProject: (project: Partial<CanvasProject>) => string;
    openProject: (id: string) => CanvasProject | null;
    loadProject: (id: string) => Promise<CanvasProject>;
    loadProjects: (entries: CanvasProjectEntry[]) => Promise<CanvasProject[]>;
    renameProject: (id: string, title: string) => Promise<void>;
    deleteProjects: (ids: string[]) => void;
    updateProject: (id: string, patch: Partial<Pick<CanvasProject, "nodes" | "connections" | "chatSessions" | "activeChatId" | "agentConfig" | "autoTitlePending" | "backgroundMode" | "showImageInfo" | "viewport" | "sidePanel" | "agentPanel" | "pendingAgentRequest">>) => void;
};

const initialViewport: ViewportTransform = { x: 0, y: 0, k: 1 };
let saveTimer: ReturnType<typeof setTimeout> | null = null;
// 访客新建画布和旧版无归属画布分开，只有前者可在首次登录时自动上传。
const guestPrefix = "guest:";
let prefix = guestPrefix;
let savedLocal = new Map<string, LocalProject>();
let legacy = new Set<string>();

export function localCanvasKey(id: string) {
    return prefix === guestPrefix && legacy.has(id) ? id : prefix + id;
}

let localWrites = Promise.resolve();
let accountCanvasSyncEnabled = false;
type Editor = {
    session: string; read: (live?: CanvasNodeData[]) => Set<string>; token: string;
    removed?: string[]; closed?: boolean; sent?: boolean; watch?: AbortController;
    revision: () => number;
    saved?: { project: CanvasProject; revision: number };
};
const editors = new Map<string, Editor>();
type Rename = Pick<CanvasProject, "id" | "title" | "updatedAt">;
type ProjectSave = { token: string; project: CanvasProject | (Rename & { key: string }); pendingKey?: string; editor?: Editor; timer?: ReturnType<typeof setTimeout> };
const pendingProjectSaves = new Map<string, ProjectSave>();
const loadingProjects = new Map<CanvasProjectEntry, Promise<CanvasProject>>();
const initialDetails = new WeakMap<CanvasProjectEntry, { token: string; request: Promise<CanvasProject | null> | null }>();

const serverKey = (key: string) => key.startsWith("server:") && !key.startsWith("server:webdav:");
const cloudKey = (key: string) => key.startsWith("http") || serverKey(key);

async function localReferences(exclude: string[], token: string, readShared = true) {
    const keys = await pendingAssetKeys(token, readShared);
    for (const [id, p] of pendingProjectSaves)
        if (p.token === token && !exclude.includes(id)) collectImageStorageKeys(p.project, keys, undefined, undefined, true);
    return [...keys].filter(cloudKey);
}

export function sameNodesExceptPosition(a: CanvasNodeData[], b: CanvasNodeData[]) {
    return a === b || (a.length === b.length && a.every((node, i) => {
        const other = b[i];
        return node === other || (node.metadata === other.metadata && node.id === other.id && node.type === other.type &&
            node.title === other.title && node.width === other.width && node.height === other.height);
    }));
}

export function trackCanvasHistory(id: string, read: Editor["read"], revision: () => number) {
    const editor: Editor = { session: nanoid(), read, revision, token: useUserStore.getState().token };
    editors.set(id, editor);
    return (keys?: Map<string, string>) => {
        editor.closed = true;
        editor.watch?.abort();
        const project = useCanvasStore.getState().openProject(id);
        const token = useUserStore.getState().token;
        if (project && editor.token === token) {
            if (keys) editor.removed = [...new Set(keys.values())].filter(serverKey);
            const pending = pendingProjectSaves.get(id);
            if (editor.sent || (pending && "nodes" in pending.project) || editor.removed?.length) queueProjectSave(project, true);
            if (keys) useAssetStore.getState().cleanupImages(undefined, keys, token);
        }
        editors.delete(id);
    };
}

export function refreshClipboardHistory(id: string) {
    const editor = editors.get(id);
    if (!editor?.sent || editor.token !== useUserStore.getState().token) return;
    const project = useCanvasStore.getState().openProject(id);
    if (project) queueProjectSave(project);
}
const savingProjects = new Set<string>();

function scheduleSave(pending: ProjectSave, delay: number) {
    pending.timer = setTimeout(() => {
        pending.timer = undefined;
        void flushProjectSave(pending.project.id);
    }, delay);
}

function accountProject(project: CanvasProject) {
    return { ...project, nodes: project.nodes.map(n => n.metadata?.videoTaskTranslation
        ? { ...n, metadata: { ...n.metadata, videoTaskTranslation: mediaLogCopy(n.metadata.videoTaskTranslation) } } : n) };
}

async function flushProjectSave(id: string): Promise<Error | void> {
    const pending = pendingProjectSaves.get(id);
    if (!pending || pending.timer || savingProjects.has(id) || useUserStore.getState().token !== pending.token) return;
    savingProjects.add(id);
    const { token, project, editor } = pending;
    try {
        if ("key" in project) {
            const { key, title, updatedAt } = project;
            const ack = await renameCanvasProject(token, id, title, updatedAt);
            if (ack.updatedAt !== updatedAt) throw new Error("画布已变更，请刷新");
            await localforage.removeItem(key);
            if (pendingProjectSaves.get(id) !== pending || token !== useUserStore.getState().token) return;
            const changes = { title, updatedAt, autoTitlePending: false };
            useCanvasStore.setState(({ projects }) => ({ projects: projects.map(entry => {
                if (entry.id !== id || "media" in entry || entry.updatedAt > updatedAt) return entry;
                const cached = "nodes" in entry ? entry : entry.cached;
                if ("nodes" in entry && ack.previous === entry.updatedAt) return { ...entry, ...changes };
                return { id, title, createdAt: entry.createdAt, updatedAt, nodeCount: ack.nodeCount, connectionCount: ack.connectionCount,
                    cached: cached?.updatedAt === ack.previous ? { ...cached, ...changes } : cached };
            }) }));
            return;
        }
        const revision = editor?.revision() ?? 0;
        const saved = editor?.saved;
        const moving = editor && !editor.closed && saved && saved.revision === revision && pendingProjectSaves.size === 1 &&
            shallow({ ...saved.project, nodes: project.nodes, updatedAt: project.updatedAt }, project) &&
            sameNodesExceptPosition(saved.project.nodes, project.nodes);
        const candidates = !moving && editor && !editor.closed ? [...editor.read(project.nodes)].filter(cloudKey) : [];
        const live = candidates.length ? collectImageStorageKeys(project, new Set(), undefined, undefined, true) : undefined;
        const held = live ? candidates.filter(key => !live.has(key)) : [];
        if (editor && held.length) editor.sent = true;
        const session = !moving && editor?.sent ? editor.session : undefined;
        const reply = await saveCanvasProject(token, accountProject(project), moving ? undefined : {
            session, held, removed: editor?.removed, keep: await localReferences([id], token, !!session || !!editor?.closed),
        });
        const stored = "watch" in reply ? reply.project : reply;
        if (pending.pendingKey && stored.updatedAt === project.updatedAt) await localforage.removeItem(pending.pendingKey);
        if (!editor || editor.closed || editor.token !== token || useUserStore.getState().token !== token) return;
        editor.saved = stored.updatedAt === project.updatedAt ? { project, revision } : undefined;
        if (!session || !("watch" in reply)) return;
        editor.sent = reply.watch;
        if (reply.watch && !editor.watch) {
            editor.watch = new AbortController();
            void watchCanvasHistory(token, session, editor.watch.signal);
        } else if (!reply.watch) {
            editor.watch?.abort();
            editor.watch = undefined;
        }
    } catch (error) {
        if (editor) editor.saved = undefined;
        console.error("画布保存失败", error);
        const message = error instanceof Error ? error.message : "";
        if ("key" in project && message !== API_CONNECTION_ERROR) {
            await localforage.removeItem(project.key);
            return error instanceof Error ? error : new Error("画布重命名失败");
        }
        if (message === "画布项目已删除") {
            if (pendingProjectSaves.get(id)?.token === token) cancelProjectSaves([id], true);
            editor?.watch?.abort();
            if (editor) editor.closed = true;
        } else if (pendingProjectSaves.get(id) === pending && message !== "引用的云端文件已删除或正在删除" && message !== "云端文件删除处理中") {
            scheduleSave(pending, 5000);
        }
    } finally {
        savingProjects.delete(id);
        if (pendingProjectSaves.get(id) !== pending) void flushProjectSave(id);
        else if (!pending.timer) pendingProjectSaves.delete(id);
    }
}

function queueProjectSave(project: ProjectSave["project"], immediate = false, createKey?: string) {
    const token = useUserStore.getState().token;
    if (!token || (!accountCanvasSyncEnabled && "nodes" in project)) return cancelProjectSaves([project.id]);
    const previous = pendingProjectSaves.get(project.id);
    clearTimeout(previous?.timer);
    // 后续编辑沿用首次上传或改名的记录，保存成功后再清理。
    const pendingKey = "key" in project ? project.key : createKey ?? previous?.pendingKey;
    if (previous?.pendingKey && previous.pendingKey !== pendingKey) void localforage.removeItem(previous.pendingKey);
    const editor = "nodes" in project ? editors.get(project.id) : undefined;
    if (editor && editor.token !== token) {
        editor.watch?.abort();
        Object.assign(editor, { token, saved: undefined, session: nanoid(), sent: false, watch: undefined });
    }
    const pending = { token, project, editor, pendingKey };
    pendingProjectSaves.set(project.id, pending);
    if (immediate) return flushProjectSave(project.id);
    scheduleSave(pending, 400);
}

function cancelProjectSaves(ids: string[], deleted = false) {
    ids.forEach((id) => {
        const pending = pendingProjectSaves.get(id);
        clearTimeout(pending?.timer);
        if (deleted && pending?.pendingKey) void localforage.removeItem(pending.pendingKey);
        pendingProjectSaves.delete(id);
    });
}

function localProjects(entries: CanvasProjectEntry[]): LocalProject[] {
    return entries.flatMap(p => "nodes" in p || "media" in p ? p : p.cached ?? []);
}

async function readLocalProject(entry: LocalProject, key = localCanvasKey(entry.id)): Promise<CanvasProject> {
    if ("nodes" in entry) return entry;
    const { id, title, createdAt, updatedAt, autoTitlePending } = entry;
    const body = await canvasProjects.getItem<Omit<CanvasProject, keyof LocalSummary>>(key);
    if (!body) throw new Error("本地画布内容缺失");
    return { id, title, createdAt, updatedAt, autoTitlePending, ...body };
}

async function writeLocalProject(project: LocalProject, key = localCanvasKey(project.id)) {
    if (!("nodes" in project)) return canvasSummaries.setItem(key, project);
    const { id, title, createdAt, updatedAt, autoTitlePending, ...body } = project;
    // 未打开的画布也需要参与媒体清理，只在摘要里保留文件引用。
    const media = [...collectImageStorageKeys(body, new Set(), undefined, undefined, true)].map(storageKey => ({ storageKey }));
    const summary: LocalSummary = { id, title, createdAt, updatedAt, autoTitlePending, media,
        nodeCount: body.nodes.length, connectionCount: body.connections.length };
    await canvasProjects.setItem(key, body);
    return canvasSummaries.setItem(key, summary);
}

async function loadLocalProjects(scope: string) {
    await readyGenerationHistory();
    const entries = new Map<string, LocalProject>();
    const guests: LocalSummary[] = [];
    const old = new Map<string, LocalProject>();
    await canvasSummaries.iterate<LocalSummary, void>((entry, key) => {
        if (key === entry.id) old.set(entry.id, entry);
        else if (key === scope + entry.id) entries.set(entry.id, entry);
        else if (key === guestPrefix + entry.id) guests.push(entry);
    });
    const key = "infinite-canvas:canvas_store";
    const migrated = "canvas-projects-by-id-v1";
    if (!await localforage.getItem(migrated)) {
        // 旧版本在 IndexedDB 不可用时写入 localStorage。保留原数据，全部写完才标记成功。
        for (const raw of [await localforage.getItem<string>(key), localStorage.getItem(key)]) {
            if (!raw) continue;
            const { projects } = JSON.parse(raw).state as { projects: CanvasProject[] };
            for (const project of projects) {
                const current = old.get(project.id);
                if (!current || Date.parse(project.updatedAt) > Date.parse(current.updatedAt)) old.set(project.id, project);
            }
        }
        try {
            for (const [id, p] of old) if ("nodes" in p) old.set(id, await writeLocalProject(p, id));
            await localforage.setItem(migrated, true);
        } catch (error) {
            console.error("画布迁移未完成，保留旧数据并在下次启动重试", error);
        }
    }
    if (scope === guestPrefix) legacy = new Set(old.keys());
    return { entries: scope === guestPrefix ? new Map([...entries, ...old]) : entries, guests };
}

async function removeLocalProject(key: string) {
    await canvasSummaries.removeItem(key);
    await canvasProjects.removeItem(key);
}

async function persistProjects(entries: CanvasProjectEntry[]) {
    const next = new Map(localProjects(entries).map(p => [p.id, p]));
    for (const id of savedLocal.keys()) if (!next.has(id)) await removeLocalProject(localCanvasKey(id));
    for (const [id, p] of next) if (savedLocal.get(id) !== p) await writeLocalProject(p);
    savedLocal = next;
}

async function reconcileCanvasProjects(token: string, scope: string, remote: CanvasProjectSummary[], local: Map<string, LocalProject>, keys: string[], hasGuests: boolean) {
    const projects = new Map<string, CanvasProjectEntry>(remote.map(p => [p.id, p]));
    const pending = new Map<string, string>();
    const createPrefix = "canvas-new:" + scope;
    for (const key of keys) {
        if (!key.startsWith(createPrefix)) continue;
        const id = key.slice(createPrefix.length);
        if (local.has(id) && !projects.has(id)) pending.set(id, key);
        else await localforage.removeItem(key);
    }
    if (pending.size > 1 || (hasGuests && pending.size)) {
        const uploads = await Promise.all([...pending.keys()].map(id => readLocalProject(local.get(id)!, scope + id)));
        if (token !== useUserStore.getState().token) return projects;
        const synced = await syncCanvasProjects(token, uploads.map(accountProject)).catch(error => console.error("画布批量补传失败", error));
        if (token !== useUserStore.getState().token) return projects;
        if (synced) {
            projects.clear();
            for (const item of synced) projects.set(item.id, item);
            await Promise.all([...pending.values()].map(key => localforage.removeItem(key)));
            pending.clear();
        } else uploads.forEach(project => local.set(project.id, project));
    }
    const stale: string[] = [];
    for (const [id, project] of local) {
        const summary = projects.get(id);
        if (!summary && !pending.has(id)) {
            stale.push(id);
            continue;
        }
        if (!summary || Date.parse(project.updatedAt) > Date.parse(summary.updatedAt)) {
            const upload = await readLocalProject(project, scope + id);
            if (token !== useUserStore.getState().token) return projects;
            queueProjectSave(upload, false, pending.get(id));
            projects.set(id, upload);
        } else {
            // 同版本缓存可复用正文，旧版只用于恢复视频任务信息。
            projects.set(id, { ...summary, cached: project });
        }
    }
    if (stale.length) {
        const prune = async () => {
            for (const id of stale) await removeLocalProject(scope + id);
        };
        await (navigator.locks?.request("infinite-canvas:projects", prune) ?? prune());
        if (token === useUserStore.getState().token) stale.forEach(id => savedLocal.delete(id));
    }
    return projects;
}

function flushLocalProjects() {
    if (!saveTimer) return;
    clearTimeout(saveTimer);
    saveTimer = null;
    const { projects } = useCanvasStore.getState();
    localWrites = localWrites.then(() => persistProjects(projects))
        .catch(error => console.error("本地画布保存失败", error));
}

const canvasStorage: PersistStorage<Pick<CanvasStore, "projects">> = {
    getItem: async () => {
        if (typeof window === "undefined") return null;
        const { token, user } = useUserStore.getState();
        const scope = user ? `user:${user.id}:` : guestPrefix;
        const config = token ? fetchSessionConfig(token).catch(error => console.error("用户配置读取失败", error)) : null;
        await localWrites;
        const load = () => loadLocalProjects(scope);
        const { entries, guests } = await (navigator.locks?.request("infinite-canvas:projects", load) ?? load())
            .catch(error => {
                console.error("本地画布读取失败", error);
                return { entries: new Map<string, LocalProject>(), guests: [] };
            });
        if (token !== useUserStore.getState().token) return null;
        prefix = scope;
        savedLocal = entries;
        let projects: Map<string, CanvasProjectEntry> = entries;
        if (token) {
            try {
                const listing = listCanvasProjects(token).catch(error => console.error("画布列表读取失败", error));
                const id = location.pathname.match(/^\/canvas\/([\w-]+)\/?$/)?.[1];
                const detail = id && !entries.has(id) && !guests.some(p => p.id === id) ? getCanvasProject(token, id) : null;
                void detail?.catch(() => {}); // 列表可能更晚返回，错误由 loadProject 统一处理。
                const [userConfig, remote] = await Promise.all([config, listing]);
                if (token !== useUserStore.getState().token) return null;
                accountCanvasSyncEnabled = !!userConfig && userConfig.syncCapabilities?.userData === true;
                if (remote && accountCanvasSyncEnabled && guests.length) {
                    // 先把访客记录移入当前账号，再同步。另一个标签页不能重复领取。
                    const claim = async () => {
                        for (const guest of guests) {
                            const key = guestPrefix + guest.id;
                            const item = await canvasSummaries.getItem<LocalSummary>(key);
                            if (!item || token !== useUserStore.getState().token) continue;
                            if (!entries.has(item.id)) {
                                const project = await readLocalProject(item, key);
                                await localforage.setItem("canvas-new:" + scope + item.id, true);
                                await writeLocalProject(project, scope + item.id);
                                entries.set(item.id, project);
                            }
                            await removeLocalProject(key);
                        }
                    };
                    await (navigator.locks?.request("infinite-canvas:projects", claim) ?? claim());
                }
                if (token !== useUserStore.getState().token) return null;
                if (remote && userConfig && (accountCanvasSyncEnabled || !entries.size)) {
                    const keys = await localforage.keys();
                    projects = await reconcileCanvasProjects(token, scope, remote, entries, keys, guests.length > 0);
                    if (token !== useUserStore.getState().token) return null;
                    // 待同步名称与正文分开，只有当前账号能恢复，不能用新时间戳覆盖旧正文。
                    const titlePrefix = "canvas-title:" + scope;
                    for (const key of keys.filter(k => k.startsWith(titlePrefix)).sort()) {
                        const change = await localforage.getItem<Rename>(key);
                        if (token !== useUserStore.getState().token) return null;
                        if (!change) continue;
                        const project = projects.get(change.id);
                        if (project && project.updatedAt < change.updatedAt) {
                            project.title = change.title;
                            queueProjectSave({ ...change, key });
                        } else await localforage.removeItem(key);
                    }
                    const entry = id && projects.get(id);
                    if (entry && !("nodes" in entry)) initialDetails.set(entry, { token, request: detail });
                }
            } catch (error) {
                console.error("Failed to hydrate canvas projects from remote", error);
            }
        }
        const sorted = [...projects.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
        return { state: { projects: sorted } };
    },
    setItem: () => {
        if (typeof window === "undefined" || !useCanvasStore.getState().hydrated) return;
        if (saveTimer) clearTimeout(saveTimer);
        saveTimer = setTimeout(flushLocalProjects, 400);
    },
    removeItem: async () => {
        flushLocalProjects();
        await localWrites;
        await persistProjects([]);
    },
};

function addProject(source: Partial<CanvasProject>, isNew: boolean) {
    const now = new Date().toISOString();
    const pendingAgentRequest = isNew ? source.pendingAgentRequest : undefined;
    const project: CanvasProject = {
        id: nanoid(), title: isNew ? source.title ?? "未命名画布" : source.title || "导入画布",
        createdAt: source.createdAt || now, updatedAt: now,
        nodes: source.nodes || [], connections: source.connections || [],
        chatSessions: (source.chatSessions || []).map(session => ({ ...session, codexThreadId: undefined, codexServiceId: undefined })),
        activeChatId: source.activeChatId || null, agentConfig: source.agentConfig || null,
        autoTitlePending: isNew, pendingAgentRequest,
        backgroundMode: source.backgroundMode || "lines", showImageInfo: source.showImageInfo || false,
        viewport: source.viewport || initialViewport,
        sidePanel: source.sidePanel || DEFAULT_CANVAS_SIDE_PANEL,
        agentPanel: pendingAgentRequest ? { ...DEFAULT_CANVAS_AGENT_PANEL, open: true } : source.agentPanel || DEFAULT_CANVAS_AGENT_PANEL,
    };
    useCanvasStore.setState(state => ({ projects: [project, ...state.projects] }));
    const createKey = prefix === guestPrefix ? undefined : "canvas-new:" + prefix + project.id;
    if (createKey) void localforage.setItem(createKey, true);
    queueProjectSave(project, false, createKey);
    return project.id;
}

export const useCanvasStore = create<CanvasStore>()(
    persist(
        (set, get) => ({
            hydrated: false,
            projects: [],
            createProject: (title, options) => addProject({ title, agentConfig: options?.agentConfig, pendingAgentRequest: options?.pendingAgentRequest }, true),
            importProject: source => addProject(source, false),
            openProject: (id) => {
                const entry = get().projects.find(p => p.id === id);
                return entry && "nodes" in entry ? entry : null;
            },
            loadProject: async (id) => {
                const entry = get().projects.find(p => p.id === id);
                if (!entry) throw new Error("画布不存在或已删除");
                return (await get().loadProjects([entry]))[0];
            },
            loadProjects: async entries => {
                const token = useUserStore.getState().token;
                const restored: [LocalProject, CanvasProject][] = [];
                const loaded = await Promise.all(entries.map(async entry => {
                    const { id } = entry;
                    if ("nodes" in entry && (!accountCanvasSyncEnabled || pendingProjectSaves.has(id))) return entry;
                    if (!token && !("media" in entry)) throw new Error("请先登录");
                    const pending = loadingProjects.get(entry);
                    if (pending) return pending;
                    const initial = initialDetails.get(entry);
                    initialDetails.delete(entry);
                    const cached = "nodes" in entry ? entry : "cached" in entry ? entry.cached : undefined;
                    const cachedAt = cached?.updatedAt === entry.updatedAt ? entry.updatedAt : undefined;
                    // 直达时已取得最新摘要。从列表进入时先校验版本，避免读取已过期的正文。
                    const key = localCanvasKey(id);
                    const source = "media" in entry ? readLocalProject(entry, key)
                        : initial?.token === token && (initial.request || cachedAt) ? Promise.resolve(initial.request)
                        : getCanvasProject(token, id, cachedAt);
                    const request = source.catch(error => {
                        if (!cachedAt || error.message !== API_CONNECTION_ERROR) throw error;
                        return null;
                    }).then(async project => {
                        const local = cached && (project ? project.nodes.some(n => n.metadata?.status === "loading" && n.metadata.videoTaskTranslation) : cachedAt)
                            ? await readLocalProject(cached, key).catch(() => null) : null;
                        project ??= local;
                        if (!project || Date.parse(project.updatedAt) < Date.parse(entry.updatedAt)) {
                            if (token !== useUserStore.getState().token || !get().projects.includes(entry)) throw new Error("画布已变更，请重试");
                            project = await getCanvasProject(token, id);
                            if (!project || Date.parse(project.updatedAt) < Date.parse(entry.updatedAt)) throw new Error("画布版本过旧，请重试");
                        }
                        if (local && project !== local) {
                            const byId = new Map<string, CanvasNodeData["metadata"]>();
                            for (const n of local.nodes) if (!byId.has(n.id)) byId.set(n.id, n.metadata);
                            for (const { id, metadata: m } of project.nodes) {
                                if (m?.status !== "loading" || !m.videoTaskId || !m.videoTaskTranslation) continue;
                                const old = byId.get(id);
                                if (old?.videoTaskId === m.videoTaskId && old.videoTaskTranslation) m.videoTaskTranslation = old.videoTaskTranslation;
                            }
                        }
                        if (project.id !== id) throw new Error("画布已变更，请重试");
                        if (project === entry) return entry;
                        const pendingTitle = pendingProjectSaves.get(id)?.project;
                        if (pendingTitle && "key" in pendingTitle && pendingTitle.updatedAt > project.updatedAt)
                            project = { ...project, title: pendingTitle.title, autoTitlePending: false };
                        const fromDisk = "media" in entry ? entry : project === local ? cached : null;
                        if (fromDisk) restored.push([fromDisk, project]);
                        return project;
                    }).finally(() => loadingProjects.delete(entry));
                    loadingProjects.set(entry, request);
                    return request;
                }));
                if (token !== useUserStore.getState().token) throw new Error("登录状态已变化");
                // 批量导出只提交一次，等待期间的编辑或删除不能被较早的读取覆盖。
                const current = new Map(get().projects.map(p => [p.id, p]));
                if (loaded.every(p => current.get(p.id) === p)) return loaded;
                for (const [i, project] of loaded.entries()) {
                    const entry = current.get(project.id);
                    if (entry !== project && entry !== entries[i]) throw new Error("画布已变更，请重试");
                    current.set(project.id, project);
                }
                for (const [source, p] of restored) if (savedLocal.get(p.id) === source) savedLocal.set(p.id, p);
                set({ projects: [...current.values()] });
                return loaded;
            },
            renameProject: async (id, title) => {
                const project = get().projects.find(p => p.id === id);
                if (!project) return;
                const updatedAt = new Date().toISOString();
                const changes = { title: title.trim() || project.title, updatedAt, autoTitlePending: false };
                const pending = pendingProjectSaves.get(id);
                if ("media" in project || ("nodes" in project && (!accountCanvasSyncEnabled || (pending && "nodes" in pending.project)))) {
                    const next = { ...project, ...changes };
                    set({ projects: get().projects.map(p => p === project ? next : p) });
                    if ("nodes" in next) queueProjectSave(next);
                    return;
                }
                const token = useUserStore.getState().token;
                if (!token) throw new Error("请先登录");
                const change = { id, title: changes.title, updatedAt };
                const key = `canvas-title:${prefix}${updatedAt}:${id}`;
                await localforage.setItem(key, change);
                if (token !== useUserStore.getState().token) return;
                if (!get().projects.includes(project)) {
                    await localforage.removeItem(key);
                    throw new Error("画布已变更，请刷新");
                }
                const error = await queueProjectSave({ ...change, key }, true);
                if (error) throw error;
                if (get().projects.includes(project))
                    set({ projects: get().projects.map(p => p === project ? { ...p, title: change.title } : p) });
            },
            deleteProjects: (ids) => {
                const token = useUserStore.getState().token;
                const editor = ids.length === 1 ? editors.get(ids[0]) : undefined;
                const selected = new Set(ids);
                const removed = localProjects(get().projects.filter(p => selected.has(p.id)));
                const keys = new Map<string, string>();
                collectImageStorageKeys(removed, new Set(), undefined, keys, true).forEach(k => keys.set(k, k));
                editor?.read(get().openProject(ids[0])?.nodes).forEach(k => keys.set(k, k));
                const removedKeys = [...new Set(keys.values())].filter(serverKey);
                cancelProjectSaves(ids, true);
                void previewStore.keys().then(keys => deleteImagePreviews(keys.filter(key =>
                    key.startsWith("canvas-node:") && selected.has(key.split(":")[1])))).catch(console.error);
                set({ projects: get().projects.filter(project => !selected.has(project.id)) });
                const send = async () => {
                    if (useUserStore.getState().token !== token) return;
                    try {
                        if (token) {
                            const keep = await localReferences(ids, token);
                            if (useUserStore.getState().token !== token) return;
                            await deleteCanvasProjects(ids, keep, editor?.session, removedKeys);
                        }
                    } catch (error) {
                        console.error("画布删除同步失败", error);
                        setTimeout(send, 5000);
                        return;
                    }
                    if (useUserStore.getState().token === token) useAssetStore.getState().cleanupImages(undefined, keys, token);
                };
                void send();
            },
            updateProject: (id, patch) => {
                const project = get().openProject(id);
                if (!project) return;
                const next = { ...project, ...patch };
                if (shallow(project, next)) return;
                // 改名尚未返回时，正文保存也要带上新标题。
                const pending = pendingProjectSaves.get(id)?.project;
                if (pending && "key" in pending) Object.assign(next, { title: pending.title, autoTitlePending: false });
                next.updatedAt = new Date().toISOString();
                set({ projects: get().projects.map(p => p === project ? next : p) });
                queueProjectSave(next);
            },
        }),
        {
            name: "canvas_summaries",
            // 本地只有 token 时，等账号确认后由下方订阅恢复，避免读到访客库。
            skipHydration: !!useUserStore.getState().token && !useUserStore.getState().user,
            storage: canvasStorage,
            onRehydrateStorage: () => () => useCanvasStore.setState({ hydrated: true }),
        },
    ),
);

useUserStore.subscribe(({ token, user }, previous) => {
    if (typeof window === "undefined" || (previous.token === token && previous.user?.id === user?.id)) return;
    flushLocalProjects();
    accountCanvasSyncEnabled = false;
    cancelProjectSaves([...pendingProjectSaves.keys()]);
    useCanvasUiStore.setState({ selectedProjectIds: [], deleteProjectIds: [], editingProjectId: null, editingProjectTitle: "" });
    useCanvasStore.setState({ hydrated: false, projects: [] });
    if (!token || user) void useCanvasStore.persist.rehydrate();
});
