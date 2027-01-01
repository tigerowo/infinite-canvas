"use client";

import { create } from "zustand";
import { persist, type PersistStorage, type StorageValue } from "zustand/middleware";

import { nanoid } from "nanoid";
import localforage from "localforage";
import { canvasSummaries, localForageStorage } from "@/lib/localforage-storage";
import { cleanupUnusedImages, collectImageStorageKeys, resolveImageUrl, STORAGE_SYNC_FAILED_EVENT, uploadImage } from "@/services/image-storage";
import { cleanupUnusedMedia, resolveMediaUrl } from "@/services/file-storage";
import { fetchUserAssetData, syncUserAssetData } from "@/services/api/user-config";
import { useUserStore } from "@/stores/use-user-store";

export type AssetKind = "text" | "image" | "video" | "audio";
export type TextAsset = AssetBase<"text"> & { data: { content: string } };
export type ImageAsset = AssetBase<"image"> & { data: { dataUrl: string; storageKey?: string; width: number; height: number; bytes: number; mimeType: string } };
export type VideoAsset = AssetBase<"video"> & { data: { url: string; storageKey?: string; width: number; height: number; bytes: number; mimeType: string } };
export type AudioAsset = AssetBase<"audio"> & { data: { url: string; storageKey?: string; bytes?: number; mimeType: string; durationMs?: number } };
export type Asset = TextAsset | ImageAsset | VideoAsset | AudioAsset;

type AssetBase<T extends AssetKind> = {
    id: string;
    kind: T;
    title: string;
    coverUrl: string;
    coverStorageKey?: string;
    tags: string[];
    category?: string;
    source?: string;
    createdAt: string;
    updatedAt: string;
    metadata?: Record<string, unknown>;
};

type AssetStore = {
    pending?: Record<string, { owner: string; change: string; edit: boolean; cleanup: string[]; blocked?: boolean }>;
    assets: Asset[];
    addAsset: (asset: Omit<Asset, "id" | "createdAt" | "updatedAt">) => string;
    updateAsset: (id: string, patch: Partial<Omit<Asset, "id" | "createdAt">>) => void;
    removeAsset: (id: string) => void;
    hydrateAccountAssets: (token: string, syncEnabled?: boolean) => Promise<void>;
    syncAccountAssets: (token: string) => Promise<void>;
    stopAccountAssetSync: () => void;
    cleanupImages: (extra?: unknown, storageKeys?: ReadonlyMap<string, string>, ownerToken?: string) => void;
};

const ASSET_STORE_KEY = "infinite-canvas:asset_store";
let activeAssetSyncToken = "";
let accountAssetSyncEnabled = false;
let assetSync = Promise.resolve();
let hydrated: () => void;
const ready = new Promise<void>(resolve => { hydrated = resolve; });

export async function pendingAssetKeys(token: string, readShared: boolean) {
    const keys = new Set<string>();
    const owner = useUserStore.getState().user?.id;
    if (!owner || !token) return keys;
    const states = [useAssetStore.getState()];
    if (readShared) {
        const read = () => localForageStorage.getItem(ASSET_STORE_KEY);
        const value = await (navigator.locks ? navigator.locks.request(ASSET_STORE_KEY, read) : read());
        if (value) states.push((JSON.parse(value) as StorageValue<AssetStore>).state);
    }
    if (useUserStore.getState().token !== token) throw new Error("登录状态已变化");
    for (const { assets, pending } of states) {
        if (!pending || !Object.keys(pending).length) continue;
        for (const a of assets) {
            const p = pending[a.id];
            if (p?.owner === owner && !p.blocked && !p.edit) collectImageStorageKeys(a, keys, undefined, undefined, true);
        }
    }
    return keys;
}
let syncTimer: number | null = null;

type AssetSnapshot = { assets: Asset[] };

export async function resolveStoredAsset(asset: Asset, localOnly = false): Promise<Asset> {
    if (asset.coverStorageKey) asset = { ...asset, coverUrl: await resolveImageUrl(asset.coverStorageKey, asset.coverUrl).catch(() => asset.coverUrl) };
    if (asset.kind === "video" && asset.data.storageKey) return { ...asset, data: { ...asset.data, url: await resolveMediaUrl(asset.data.storageKey, asset.data.url) } };
    if (asset.kind === "audio" && asset.data.storageKey) return { ...asset, data: { ...asset.data, url: await resolveMediaUrl(asset.data.storageKey, asset.data.url) } };
    if (asset.kind !== "image") return asset;
    if (asset.data.storageKey) {
        const dataUrl = await resolveImageUrl(asset.data.storageKey, asset.data.dataUrl);
        const directCover = asset.data.storageKey.startsWith("server:") && /[?&]direct=1(?:&|#|$)/.test(asset.coverUrl) && (asset.coverUrl === asset.data.dataUrl || asset.coverUrl.startsWith(`/api/files/${encodeURIComponent(asset.data.storageKey.slice(7))}/content`));
        return {
            ...asset,
            coverUrl: !asset.coverStorageKey && (asset.coverUrl.startsWith("blob:") || directCover) ? dataUrl : asset.coverUrl,
            data: { ...asset.data, dataUrl },
        };
    }
    if (!/^data:/i.test(asset.data.dataUrl)) return asset;
    const image = await uploadImage(asset.data.dataUrl, { localOnly });
    return { ...asset, coverUrl: !asset.coverStorageKey && asset.coverUrl === asset.data.dataUrl ? image.url : asset.coverUrl, data: { ...asset.data, dataUrl: image.url, storageKey: image.storageKey, bytes: image.bytes, mimeType: image.mimeType } };
}

let lastPending: AssetStore["pending"];
const assetStorage: PersistStorage<AssetStore> = {
    getItem: async (name) => {
        const value = await localForageStorage.getItem(name);
        if (!value) return null;
        const parsed = JSON.parse(value) as StorageValue<AssetStore>;
        lastPending = parsed.state.pending;
        parsed.state.assets = await Promise.all(parsed.state.assets.map(a => resolveStoredAsset(a).catch(() => a)));
        return parsed;
    },
    setItem: (name, value) => {
        const previous = lastPending;
        const { assets, pending } = value.state;
        lastPending = pending;
        const owner = useUserStore.getState().user?.id;
        if (!owner || !pending || !navigator.locks) return localForageStorage.setItem(name, JSON.stringify(value));
        return navigator.locks.request(name, async () => {
            const raw = await localForageStorage.getItem(name);
            const disk = raw && (JSON.parse(raw) as StorageValue<AssetStore>).state;
            if (disk && disk.pending) {
                const keep = new Map(Object.entries(disk.pending).filter(([id, p]) =>
                    p.owner === owner && previous?.[id]?.change !== p.change && (!pending[id] || pending[id] === previous?.[id])));
                if (keep.size) value.state = {
                    ...value.state, pending: { ...pending, ...Object.fromEntries(keep) },
                    assets: [...disk.assets.filter(a => keep.has(a.id)), ...assets.filter(a => !keep.has(a.id))],
                };
            }
            await localForageStorage.setItem(name, JSON.stringify(value));
        });
    },
    removeItem: (name) => localForageStorage.removeItem(name),
};

export const useAssetStore = create<AssetStore>()(
    persist(
        (set, get) => ({
            assets: [],
            addAsset: (asset) => {
                const now = new Date().toISOString();
                const id = nanoid();
                saveAsset(id, { ...asset, id, createdAt: now, updatedAt: now } as Asset);
                return id;
            },
            updateAsset: (id, patch) => saveAsset(id, undefined, patch),
            removeAsset: id => saveAsset(id),
            hydrateAccountAssets: async (token, syncEnabled = false) => {
                if (!token) return;
                await ready;
                if (token !== useUserStore.getState().token) return;
                if (activeAssetSyncToken !== token) get().stopAccountAssetSync();
                activeAssetSyncToken = token;
                accountAssetSyncEnabled = syncEnabled;
                if (syncEnabled && Object.values(get().pending || {}).some(p => !p.blocked && p.owner === useUserStore.getState().user?.id)) scheduleAssetSync();
                return serialAssetSync(token, async () => {
                    const remote = await fetchUserAssetData<AssetSnapshot>(token);
                    const remoteAssets = await Promise.all(
                        (Array.isArray(remote?.assets) ? remote.assets : []).map((asset) =>
                            asset.coverStorageKey || (asset.kind !== "text" && asset.data.storageKey) ? resolveStoredAsset(asset).catch(() => asset) : asset,
                        ),
                    );
                    if (token !== useUserStore.getState().token || token !== activeAssetSyncToken) return;
                    if (syncEnabled) {
                        const owner = useUserStore.getState().user?.id;
                        const pending = Object.fromEntries(Object.entries(get().pending || {}).filter(([, p]) => owner && p.owner === owner));
                        set({ pending, assets: [...get().assets.filter(a => pending[a.id]), ...remoteAssets.filter(a => !pending[a.id])] });
                    } else {
                        const localHasAssets = get().assets.length > 0;
                        if (!localHasAssets && remoteAssets.length) {
                            set({ assets: remoteAssets });
                        }
                    }
                });
            },
            syncAccountAssets: async (token) => {
                if (!token || token !== activeAssetSyncToken || !accountAssetSyncEnabled) return;
                return serialAssetSync(token, async () => {
                    const owner = useUserStore.getState().user?.id;
                    const pending = new Map(Object.entries(get().pending || {}).filter(([, p]) => owner && p.owner === owner && !p.blocked));
                    if (!pending.size || token !== activeAssetSyncToken) return;
                    const edits: Record<string, Partial<Asset>> = Object.create(null);
                    const removed = new Set(pending.keys());
                    const assets = get().assets.filter(({ id, title, tags, category, source, updatedAt }) => {
                        if (!removed.delete(id)) return false;
                        if (!pending.get(id)?.edit) return true;
                        edits[id] = { title, tags, category, source, updatedAt };
                        return false;
                    });
                    const blocked = new Set<string>(), retry = new Set<string>();
                    const missing = "引用的云端文件已删除或正在删除", deleting = "云端文件删除处理中";
                    const hasEdits = Object.keys(edits).length > 0;
                    const send = async (items: Asset[], batch = true): Promise<void> => {
                        if (token !== useUserStore.getState().token) return;
                        const drop = batch && !retry.size ? [...removed] : [];
                        if (!items.length && !drop.length && !hasEdits) return;
                        try {
                            const result = await syncUserAssetData(token, {
                                assets: items, removed: drop, edits: batch ? edits : undefined, reportMissing: items.length > 1,
                            });
                            if (!result || !("missing" in result)) return;
                            const ids = result.missing as Record<string, boolean>;
                            for (const a of items) {
                                const key = a.kind !== "text" && a.data.storageKey;
                                if (key && key.startsWith("server:") && ids[key.slice(7)] === true) blocked.add(a.id);
                            }
                            const valid = items.filter(a => !blocked.has(a.id));
                            if (valid.length === items.length) throw new Error(missing);
                            return send(valid);
                        } catch (error) {
                            if (!items.length || !(error instanceof Error) || ![missing, deleting].includes(error.message) && !error.message.startsWith("媒体未转存")) throw error;
                            if (error.message.startsWith("媒体未转存")) window.dispatchEvent(new CustomEvent(STORAGE_SYNC_FAILED_EVENT, { detail: error.message }));
                            if (!batch || (items.length === 1 && !drop.length && !hasEdits)) {
                                (error.message === deleting ? retry : blocked).add(items[0].id);
                                return;
                            }
                            for (const item of items.reverse()) await send([item], false);
                            if (retry.size) removed.forEach(id => retry.add(id));
                            return send([]);
                        }
                    };
                    await send(assets);
                    if (token !== activeAssetSyncToken || token !== useUserStore.getState().token) return;
                    const remaining = { ...get().pending }, keys = new Map<string,string>();
                    for (const [id, p] of pending) if (remaining[id] === p && !retry.has(id)) {
                        if (blocked.has(id)) { remaining[id] = { ...p, blocked: true }; continue; }
                        delete remaining[id];
                        p.cleanup.forEach(k => keys.set(k,k));
                    }
                    set({ pending: remaining });
                    if (keys.size) get().cleanupImages(undefined, keys, token);
                    if (retry.size && !syncTimer) syncTimer = window.setTimeout(scheduleAssetSync, 5000);
                });
            },
            stopAccountAssetSync: () => {
                activeAssetSyncToken = "";
                if (syncTimer) window.clearTimeout(syncTimer);
                syncTimer = null;
            },
            cleanupImages: (extra, storageKeys, ownerToken = useUserStore.getState().token) => {
                let attempt = 0;
                const run = async () => {
                    if (useUserStore.getState().token !== ownerToken) return;
                    try {
                        const { useCanvasStore, localCanvasKey } = await import("@/app/(user)/canvas/stores/use-canvas-store");
                        // 迁移和恢复完成前，旧画布引用的文件还不在 projects 里。
                        if (!useCanvasStore.getState().hydrated) {
                            const stop = useCanvasStore.persist.onFinishHydration(() => { stop(); void run(); });
                            return;
                        }
                        const { loadLocalAgentSkills, useAgentSkillStore } = await import("@/stores/use-agent-skill-store");
                        const keys = await pendingAssetKeys(ownerToken, !!storageKeys?.size);
                        // 文件库由各账号共享，保护未登录账号和旧版画布引用的本地文件。
                        await canvasSummaries.iterate<{ id: string }, void>((entry, key) => {
                            if (key !== localCanvasKey(entry.id)) collectImageStorageKeys(entry, keys);
                        });
                        await Promise.all(["image_generation_logs", "video_generation_logs"].map(storeName =>
                            localforage.createInstance({ name: "infinite-canvas", storeName }).iterate(log => {
                                collectImageStorageKeys(log, keys, storageKeys, undefined, true);
                            })));
                        await useAgentSkillStore.getState().loadSkills();
                        const skillStore = useAgentSkillStore.getState();
                        const localSkills = ownerToken ? await loadLocalAgentSkills() : [];
                        const { useConfigStore } = await import("@/stores/use-config-store");
                        const used = { assets: get().assets, projects: useCanvasStore.getState().projects, extra, elements: useConfigStore.getState().config.videoElementList,
                            skills: [...skillStore.systemSkills, ...skillStore.userSkills, ...localSkills] };
                        storageKeys = await cleanupUnusedImages(used, storageKeys, ownerToken, keys);
                        if (useUserStore.getState().token === ownerToken) await cleanupUnusedMedia(keys);
                    } catch (error) {
                        console.error("媒体引用检查或清理失败", error);
                    }
                    if (storageKeys?.size && attempt < 4) window.setTimeout(run, [5000, 60000, 300000][Math.min(attempt++, 2)]);
                };
                window.setTimeout(run, 0);
            },
        }),
        {
            name: ASSET_STORE_KEY,
            storage: assetStorage,
            onRehydrateStorage: () => () => hydrated(),
            partialize: (state) => ({ assets: state.assets, pending: state.pending }) as StorageValue<AssetStore>["state"],
        },
    ),
);

function serialAssetSync(token: string, run: () => Promise<void>) {
    const request = assetSync.then(() => {
        if (token !== useUserStore.getState().token) throw new Error("登录状态已变化");
        return run();
    });
    assetSync = request.catch(() => {});
    return request;
}

function saveAsset(id: string, asset?: Asset, patch?: Parameters<AssetStore["updateAsset"]>[1]) {
    const { token, user } = useUserStore.getState();
    const state = useAssetStore.getState();
    const old = state.assets.find(a => a.id === id);
    if (!old && !asset) return;
    const next = patch ? { ...old, ...patch, updatedAt: new Date().toISOString() } as Asset : asset;
    const edit = !!old && !!next && old.kind === next.kind && old.data === next.data &&
        old.coverUrl === next.coverUrl && old.coverStorageKey === next.coverStorageKey && old.metadata === next.metadata;
    const key = old && old.kind !== "text" && old.data.storageKey;
    const cleanup = key && (!next || next.kind === "text" || next.data.storageKey !== key) ? [key] : [];
    if (old?.coverStorageKey && old.coverStorageKey !== next?.coverStorageKey) cleanup.push(old.coverStorageKey);
    const sync = token && user && (activeAssetSyncToken !== token || accountAssetSyncEnabled);
    const pending = { ...state.pending };
    if (sync) {
        const prior = pending[id]?.owner === user.id ? pending[id] : undefined;
        pending[id] = { owner: user.id, change: nanoid(), edit: edit && (prior?.edit ?? true), cleanup: [...(prior?.cleanup || []), ...cleanup] };
    }
    useAssetStore.setState({ pending, assets: !next ? state.assets.filter(a => a.id !== id)
        : old ? state.assets.map(a => a.id === id ? next : a) : [next, ...state.assets] });
    if (sync) scheduleAssetSync();
    else if (cleanup.length) state.cleanupImages(undefined, new Map(cleanup.map(k => [k,k])), token);
}

function scheduleAssetSync() {
    if (syncTimer) window.clearTimeout(syncTimer);
    const token = useUserStore.getState().token;
    syncTimer = window.setTimeout(() => {
        syncTimer = null;
        void useAssetStore.getState().syncAccountAssets(token).catch(() => {
            if (token === activeAssetSyncToken && token === useUserStore.getState().token && Object.keys(useAssetStore.getState().pending || {}).length)
                syncTimer = window.setTimeout(scheduleAssetSync, 5000);
        });
    }, 600);
}

export function mergeAssets(remoteAssets: Asset[], localAssets: Asset[]) {
    const records = new Map<string, Asset>();
    [...localAssets, ...remoteAssets].forEach((asset) => {
        const previous = records.get(asset.id);
        if (!previous || Date.parse(asset.updatedAt || "") >= Date.parse(previous.updatedAt || "")) {
            records.set(asset.id, asset);
        }
    });
    return Array.from(records.values()).sort((a, b) => Date.parse(b.updatedAt || "") - Date.parse(a.updatedAt || ""));
}
