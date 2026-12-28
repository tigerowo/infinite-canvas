import { create } from "zustand";
import { shallow } from "zustand/vanilla/shallow";
import { persist, type PersistStorage, type StorageValue } from "zustand/middleware";

import { nanoid } from "nanoid";
import { localForageStorage } from "@/lib/localforage-storage";
import { pendingAssetKeys, useAssetStore } from "@/stores/use-asset-store";
import { collectImageStorageKeys, deleteImagePreviews } from "@/services/image-storage";
import { mediaLogCopy } from "@/services/api/generation-logs";
import { deleteCanvasProjects, listCanvasProjects, saveCanvasProject, syncCanvasProjects, watchCanvasHistory } from "@/services/api/canvas-tasks";
import { fetchUserConfig } from "@/services/api/user-config";
import { useUserStore } from "@/stores/use-user-store";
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

type CanvasStore = {
    hydrated: boolean;
    projects: CanvasProject[];
    createProject: (title?: string, options?: { agentConfig?: CanvasAgentConfig; pendingAgentRequest?: CanvasPendingAgentRequest }) => string;
    importProject: (project: Partial<CanvasProject>) => string;
    openProject: (id: string) => CanvasProject | null;
    renameProject: (id: string, title: string) => void;
    deleteProjects: (ids: string[]) => void;
    updateProject: (id: string, patch: Partial<Pick<CanvasProject, "nodes" | "connections" | "chatSessions" | "activeChatId" | "agentConfig" | "autoTitlePending" | "backgroundMode" | "showImageInfo" | "viewport" | "sidePanel" | "agentPanel" | "pendingAgentRequest">>) => void;
    syncWithRemote: (token: string, syncEnabled: boolean) => Promise<void>;
    setSyncEnabled: (enabled: boolean) => void;
};

const initialViewport: ViewportTransform = { x: 0, y: 0, k: 1 };
const CANVAS_STORE_KEY = "infinite-canvas:canvas_store";
type PersistedCanvasState = Pick<CanvasStore, "projects">;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let queuedPersistState: PersistedCanvasState | null = null;
let accountCanvasSyncEnabled = false;
type Editor = {
    session: string; read: (live?: CanvasNodeData[]) => Set<string>; token: string;
    removed?: string[]; closed?: boolean; sent?: boolean; watch?: AbortController;
    revision: () => number;
    saved?: { project: CanvasProject; revision: number };
};
const editors = new Map<string, Editor>();
type ProjectSave = { token: string; project: CanvasProject; editor?: Editor; timer?: ReturnType<typeof setTimeout> };
const pendingProjectSaves = new Map<string, ProjectSave>();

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
            if (editor.sent || pendingProjectSaves.has(id) || editor.removed?.length) queueProjectSave(project, true);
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

function waitForUserStoreHydration() {
    if (useUserStore.persist.hasHydrated()) return Promise.resolve();

    return new Promise<void>((resolve) => {
        let unsubscribe = () => { };
        unsubscribe = useUserStore.persist.onFinishHydration(() => {
            unsubscribe();
            resolve();
        });
        if (useUserStore.persist.hasHydrated()) {
            unsubscribe();
            resolve();
        }
    });
}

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

async function flushProjectSave(id: string) {
    const pending = pendingProjectSaves.get(id);
    if (!pending || pending.timer || savingProjects.has(id) || !accountCanvasSyncEnabled || useUserStore.getState().token !== pending.token) return;
    savingProjects.add(id);
    const { token, project, editor } = pending;
    try {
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
        if (!editor || editor.closed || editor.token !== token || useUserStore.getState().token !== token) return;
        const stored = "watch" in reply ? reply.project : reply;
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
        if (message === "画布项目已删除") {
            if (pendingProjectSaves.get(id)?.token === token) cancelProjectSaves([id]);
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

function queueProjectSave(project: CanvasProject, immediate = false) {
    const token = useUserStore.getState().token;
    if (!token || !accountCanvasSyncEnabled) return cancelProjectSaves([project.id]);
    clearTimeout(pendingProjectSaves.get(project.id)?.timer);
    const editor = editors.get(project.id);
    if (editor && editor.token !== token) {
        editor.watch?.abort();
        Object.assign(editor, { token, saved: undefined, session: nanoid(), sent: false, watch: undefined });
    }
    const pending = { token, project, editor };
    pendingProjectSaves.set(project.id, pending);
    if (immediate) void flushProjectSave(project.id);
    else scheduleSave(pending, 400);
}

function cancelProjectSaves(ids: string[]) {
    ids.forEach((id) => {
        clearTimeout(pendingProjectSaves.get(id)?.timer);
        pendingProjectSaves.delete(id);
    });
}

async function reconcileCanvasProjects(
    token: string,
    remoteProjects: CanvasProject[],
    localProjects: CanvasProject[],
) {
    const remoteById = new Map(
        remoteProjects.map((project) => [project.id, project]),
    );
    const missingProjects = localProjects.filter(
        (project) => !remoteById.has(project.id),
    );
    const existingLocalProjects = localProjects.filter((project) =>
        remoteById.has(project.id),
    );
    const projects = missingProjects.length
        ? await syncCanvasProjects(token, missingProjects.map(accountProject))
            .then((syncedProjects) =>
                mergeCanvasProjects(
                    syncedProjects,
                    existingLocalProjects,
                ),
            )
            .catch(error => {
                if (token === useUserStore.getState().token && error instanceof Error &&
                    (error.message.startsWith("媒体未转存") || error.message === "引用的云端文件已删除或正在删除" || error.message === "云端文件删除处理中"))
                    missingProjects.forEach(p => queueProjectSave(p));
                return mergeCanvasProjects(remoteProjects, localProjects);
            })
        : mergeCanvasProjects(remoteProjects, existingLocalProjects);

    localProjects.forEach((project) => {
        const remote = remoteById.get(project.id);
        if (
            remote &&
            Date.parse(project.updatedAt || "") >
            Date.parse(remote.updatedAt || "")
        ) {
            queueProjectSave(project);
        }
    });

    const local = new Map(localProjects.map(p => [p.id, p]));
    for (const project of projects) {
        const saved = local.get(project.id);
        if (!saved || saved === project) continue;
        for (const { id, metadata: m } of project.nodes) {
            if (m?.status !== "loading" || !m.videoTaskId || !m.videoTaskTranslation) continue;
            const old = saved.nodes.find(n => n.id === id)?.metadata;
            if (old?.videoTaskId === m.videoTaskId && old.videoTaskTranslation) m.videoTaskTranslation = old.videoTaskTranslation;
        }
    }
    return projects;
}

const canvasStorage: PersistStorage<CanvasStore> = {
    getItem: async (name) => {
        await waitForUserStoreHydration();
        const localValue = await localForageStorage.getItem(name);
        const token = useUserStore.getState().token;
        const localParsed = localValue
            ? (JSON.parse(localValue) as StorageValue<CanvasStore>)
            : null;
        const localProjects =
            (localParsed?.state as PersistedCanvasState)?.projects || [];
        const localHasData =
            Array.isArray(localProjects) && localProjects.length > 0;

        if (token) {
            try {
                const [userConfig, remoteProjects] = await Promise.all([
                    fetchUserConfig(token),
                    listCanvasProjects(token),
                ]);
                accountCanvasSyncEnabled =
                    userConfig.syncCapabilities?.userData === true;

                if (accountCanvasSyncEnabled && localHasData) {
                    const projects = await reconcileCanvasProjects(
                        token,
                        remoteProjects,
                        localProjects,
                    );

                    const nextState = { projects };
                    const parsed = {
                        state: nextState,
                        version: 0,
                    } as StorageValue<CanvasStore>;
                    queuedPersistState = nextState;
                    await localForageStorage.setItem(
                        name,
                        JSON.stringify(parsed),
                    );
                    return parsed;
                }

                if (
                    remoteProjects.length > 0 &&
                    (accountCanvasSyncEnabled || !localHasData)
                ) {
                    const nextState = { projects: remoteProjects };
                    const parsed = {
                        state: nextState,
                        version: 0,
                    } as StorageValue<CanvasStore>;
                    queuedPersistState = nextState;
                    await localForageStorage.setItem(
                        name,
                        JSON.stringify(parsed),
                    );
                    return parsed;
                }
            } catch (error) {
                console.error(
                    "Failed to hydrate canvas projects from remote",
                    error,
                );
            }
        }

        if (!localParsed) return null;
        queuedPersistState = localParsed.state as PersistedCanvasState;
        return localParsed;
    },

    setItem: (name, value) => {
        const nextState = value.state as PersistedCanvasState;
        if (
            queuedPersistState &&
            queuedPersistState.projects === nextState.projects
        ) {
            return;
        }
        queuedPersistState = nextState;
        if (saveTimer) clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
            saveTimer = null;
            void localForageStorage.setItem(name, JSON.stringify(value));
        }, 400);
    },
    removeItem: (name) => localForageStorage.removeItem(name),
};

export const useCanvasStore = create<CanvasStore>()(
    persist(
        (set, get) => ({
            hydrated: false,
            projects: [],
            createProject: (title = "未命名画布", options) => {
                const now = new Date().toISOString();
                const id = nanoid();
                const project: CanvasProject = {
                    id,
                    title,
                    createdAt: now,
                    updatedAt: now,
                    nodes: [],
                    connections: [],
                    chatSessions: [],
                    activeChatId: null,
                    agentConfig: options?.agentConfig || null,
                    autoTitlePending: true,
                    pendingAgentRequest: options?.pendingAgentRequest,
                    backgroundMode: "lines",
                    showImageInfo: false,
                    viewport: initialViewport,
                    sidePanel: DEFAULT_CANVAS_SIDE_PANEL,
                    agentPanel: options?.pendingAgentRequest ? { ...DEFAULT_CANVAS_AGENT_PANEL, open: true } : DEFAULT_CANVAS_AGENT_PANEL,
                };
                set((state) => ({
                    projects: [project, ...state.projects],
                }));
                queueProjectSave(project);
                return id;
            },
            importProject: (source) => {
                const now = new Date().toISOString();
                const project: CanvasProject = {
                    id: nanoid(),
                    title: source.title || "导入画布",
                    createdAt: source.createdAt || now,
                    updatedAt: now,
                    nodes: source.nodes || [],
                    connections: source.connections || [],
                    chatSessions: (source.chatSessions || []).map((session) => ({ ...session, codexThreadId: undefined, codexServiceId: undefined })),
                    activeChatId: source.activeChatId || null,
                    agentConfig: source.agentConfig || null,
                    autoTitlePending: false,
                    backgroundMode: source.backgroundMode || "lines",
                    showImageInfo: source.showImageInfo || false,
                    viewport: source.viewport || initialViewport,
                    sidePanel: source.sidePanel || DEFAULT_CANVAS_SIDE_PANEL,
                    agentPanel: source.agentPanel || DEFAULT_CANVAS_AGENT_PANEL,
                };
                set((state) => ({
                    projects: [project, ...state.projects],
                }));
                queueProjectSave(project);
                return project.id;
            },
            openProject: (id) =>
                get().projects.find((item) => item.id === id) || null,
            renameProject: (id, title) => {
                const project = get().projects.find(
                    (item) => item.id === id,
                );
                if (!project) return;
                const nextProject = {
                    ...project,
                    title: title.trim() || project.title,
                    autoTitlePending: false,
                    updatedAt: new Date().toISOString(),
                };
                set((state) => ({
                    projects: state.projects.map((item) =>
                        item.id === id ? nextProject : item,
                    ),
                }));
                queueProjectSave(nextProject);
            },
            deleteProjects: (ids) => {
                const token = useUserStore.getState().token;
                const editor = ids.length === 1 ? editors.get(ids[0]) : undefined;
                const selected = new Set(ids);
                const removed = get().projects.filter(p => selected.has(p.id));
                const keys = new Map<string, string>();
                collectImageStorageKeys(removed, new Set(), undefined, keys, true).forEach(k => keys.set(k, k));
                editor?.read(removed[0]?.nodes).forEach(k => keys.set(k, k));
                const removedKeys = [...new Set(keys.values())].filter(serverKey);
                cancelProjectSaves(ids);
                void deleteImagePreviews(removed.flatMap(p => p.nodes.map(node => `canvas-node:${p.id}:${node.id}`)));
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
                const project = get().projects.find(
                    (item) => item.id === id,
                );
                if (!project) return;
                const nextProject = {
                    ...project,
                    ...patch,
                    updatedAt: new Date().toISOString(),
                };
                set((state) => ({
                    projects: state.projects.map((item) =>
                        item.id === id ? nextProject : item,
                    ),
                }));
                queueProjectSave(nextProject);
            },
            syncWithRemote: async (token, syncEnabled) => {
                accountCanvasSyncEnabled = syncEnabled;
                if (!syncEnabled) return;
                const localProjects = get().projects;
                const remoteProjects = await listCanvasProjects(token).catch(
                    () => null,
                );
                if (!remoteProjects) return;
                const projects = await reconcileCanvasProjects(
                    token,
                    remoteProjects,
                    localProjects,
                );
                if (saveTimer) {
                    clearTimeout(saveTimer);
                    saveTimer = null;
                }
                const nextState = { projects };
                queuedPersistState = nextState;
                set(nextState);
                await localForageStorage.setItem(
                    CANVAS_STORE_KEY,
                    JSON.stringify({ state: nextState, version: 0 }),
                );
            },
            setSyncEnabled: (enabled) => {
                accountCanvasSyncEnabled = enabled;
            },
        }),
        {
            name: CANVAS_STORE_KEY,
            storage: canvasStorage,
            partialize: (state) =>
                ({
                    projects: state.projects,
                }) as StorageValue<CanvasStore>["state"],
            onRehydrateStorage: () => () => {
                useCanvasStore.setState({ hydrated: true });
            },
        },
    ),
);

export function mergeCanvasProjects(
    remoteProjects: CanvasProject[],
    localProjects: CanvasProject[],
): CanvasProject[] {
    const projects = new Map<string, CanvasProject>();
    [...localProjects, ...remoteProjects].forEach((project) => {
        const previous = projects.get(project.id);
        if (
            !previous ||
            Date.parse(project.updatedAt || "") >=
            Date.parse(previous.updatedAt || "")
        ) {
            projects.set(project.id, project);
        }
    });
    return Array.from(projects.values()).sort(
        (a, b) =>
            Date.parse(b.updatedAt || "") -
            Date.parse(a.updatedAt || ""),
    );
}
