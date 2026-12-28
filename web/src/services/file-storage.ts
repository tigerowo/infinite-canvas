"use client";

import { mediaFiles as store } from "@/lib/localforage-storage";
import { nanoid } from "nanoid";

import { uploadAnonymousStorageFile } from "@/services/anonymous-storage";
import { getStorageObjectInfo } from "@/services/api/storage";
export { clearStorageConfigCache } from "@/services/image-storage";
import { inlineMediaBlob, autoSyncToCloud, canUseGlobalStorage, collectImageStorageKeys, deleteStoredImages as deleteStoredFiles, getProxyUrl, loadUserStorageProvider, toProviderPayload, loadStorageConfig, type UserWebDAVStorageProvider } from "@/services/image-storage";
import { useUserStore } from "@/stores/use-user-store";

export type UploadedFile = { url: string; storageKey: string; bytes: number; mimeType: string; width?: number; height?: number; durationMs?: number };

const objectUrls = new Map<string, string>();

export async function uploadMediaFile(input: string | Blob, prefix = "file", syncId?: string, tokenOverride?: string, studio?: string): Promise<UploadedFile> {
    const inline = typeof input === "string" && /^data:/i.test(input);
    const blob = typeof input === "string" ? inlineMediaBlob(input) ?? await (await fetch(input)).blob() : input;
    const uploaded = await autoSyncToCloud(syncId || blob, async () => {
        const metadataUrl = blob.type.startsWith("video/") ? URL.createObjectURL(blob) : undefined;
        try {
            const media = await uploadMediaBlobToServer(blob, input instanceof File ? input.name : prefix, metadataUrl, tokenOverride, studio);
            if (inline && !media.url.startsWith("blob:")) await store.setItem(media.storageKey, blob).catch(console.warn);
            return media;
        } finally {
            if (metadataUrl) URL.revokeObjectURL(metadataUrl);
        }
    });
    if (uploaded) return uploaded;
    const storageKey = `${prefix}:${inline && syncId ? "inline:" : ""}${nanoid()}`;
    return cacheMedia({ storageKey, bytes: blob.size, mimeType: blob.type || "application/octet-stream" }, blob);
}

export async function uploadAssetMediaFile(file: File, prefix = "asset-media"): Promise<UploadedFile> {
    try {
        return await uploadMediaBlobToServer(file, file.name || `${prefix}-${nanoid()}`);
    } catch (error) {
        if (error instanceof Error && !error.message.includes("服务端对象存储未启用")) throw error;
        return uploadMediaFile(file, prefix);
    }
}

export async function downloadRemoteMedia(url: string, options?: { signal?: AbortSignal; direct?: boolean }) {
    const response = await fetch(options?.direct ? url : getProxyUrl(url), { signal: options?.signal });
    if (!response.ok) throw new Error(`媒体下载失败：${response.status}`);
    const blob = await response.blob();
    if (blob.type.includes("json") || blob.type.startsWith("text/")) {
        const text = await blob.text().catch(() => "");
        let message = "";
        try {
            const payload = JSON.parse(text) as { msg?: string; message?: string };
            message = payload.msg || payload.message || "";
        } catch {
            message = text;
        }
        throw new Error(message || "媒体下载失败");
    }
    return blob;
}

export async function uploadRemoteMediaToServer(url: string, filename: string): Promise<UploadedFile> {
    const blob = await downloadRemoteMedia(url);
    return uploadMediaBlobToServer(blob, filename);
}

async function uploadMediaBlobToServer(blob: Blob, filename: string, metadataUrl?: string, tokenOverride?: string, studio?: string): Promise<UploadedFile> {
    const config = await loadStorageConfig().catch(() => null);
    if (tokenOverride !== undefined && useUserStore.getState().token !== tokenOverride) {
        throw new Error("登录状态已变化");
    }
    const userProvider = config?.allowUserProvider ? loadUserStorageProvider() : null;
    if (!config || (!canUseGlobalStorage(config) && !userProvider)) throw new Error("服务端对象存储未启用");
    const token = tokenOverride === undefined ? useUserStore.getState().token : tokenOverride;
    if (userProvider?.type === "webdav") {
        const directUpload = await uploadWebDAVMediaDirect(blob, filename, userProvider, studio);
        if (directUpload) return directUpload;
    }
    if (!token) {
        if (!userProvider) throw new Error("请先登录后再同步媒体");
        const uploaded = await uploadAnonymousStorageFile<UploadedFile>(blob, filename, toProviderPayload(userProvider));
        return cacheMedia(uploaded, blob);
    }
    const formData = new FormData();
    if (studio) formData.append("studio", studio);
    formData.append("file", blob, filename);
    if (userProvider) formData.append("provider", JSON.stringify(toProviderPayload(userProvider)));
    const response = await fetch("/api/v1/files", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: formData });
    const payload = (await response.json().catch(() => null)) as { code?: number; msg?: string; data?: UploadedFile } | null;
    if (!response.ok || payload?.code !== 0 || !payload.data) throw new Error(payload?.msg || "媒体同步失败");
    const meta = metadataUrl || payload.data.mimeType?.startsWith("video/") ? await readVideoMeta(metadataUrl || payload.data.url) : {};
    return { ...payload.data, bytes: payload.data.bytes || blob.size, mimeType: payload.data.mimeType || blob.type || "application/octet-stream", ...meta };
}

async function uploadWebDAVMediaDirect(blob: Blob, filename: string, provider: UserWebDAVStorageProvider, studio?: string): Promise<UploadedFile | null> {
    const direct = await import("@/services/webdav-direct-storage");
    const uploaded = await direct.persistDirectWebDAV(provider, blob, filename, studio);
    return uploaded ? cacheMedia(uploaded, blob) : null;
}

async function cacheMedia(uploaded: Omit<UploadedFile, "url">, blob: Blob): Promise<UploadedFile> {
    const url = await setMediaBlob(uploaded.storageKey, blob);
    const meta = blob.type.startsWith("video/") ? await readVideoMeta(url) : {};
    return { ...uploaded, url, bytes: uploaded.bytes || blob.size, mimeType: uploaded.mimeType || blob.type || "application/octet-stream", ...meta };
}

export async function uploadMediaBlob(blob: Blob, filename: string): Promise<UploadedFile> {
    return uploadMediaBlobToServer(blob, filename);
}

export async function resolveMediaUrl(storageKey?: string, fallback = "") {
    if (!storageKey) return fallback;
    const cached = objectUrls.get(storageKey);
    if (cached) return cached;
    const id = storageKey.startsWith("server:") && !storageKey.startsWith("server:webdav:") ? storageKey.slice(7) : "";
    if (id && fallback && !fallback.startsWith("blob:") && !fallback.includes("direct=1") && !fallback.startsWith("/webdav-media/")) return fallback;
    const info = id ? await getStorageObjectInfo(id).catch(() => null) : null;
    if (info?.publicUrl) return info.publicUrl;
    const blob = await store.getItem<Blob>(storageKey).catch(() => null);
    if (blob) {
        const url = URL.createObjectURL(blob);
        objectUrls.set(storageKey, url);
        return url;
    }
    if (storageKey.startsWith("server:webdav:")) {
        const provider = loadUserStorageProvider();
        if (provider?.type !== "webdav") return fallback;
        const direct = await import("@/services/webdav-direct-storage");
        return direct.directWebDAVMediaUrl(provider, direct.directWebDAVObjectKey(storageKey));
    }
    if (id && info) {
        const provider = loadUserStorageProvider();
        if (info.direct && provider?.type === "webdav") {
            const direct = await import("@/services/webdav-direct-storage");
            try {
                return await direct.directWebDAVMediaUrl(provider, info.objectKey);
            } catch (error) {
                if (!useUserStore.getState().token || !direct.isWebDAVDirectUnavailable(error)) throw error;
            }
        }
        return `/api/files/${encodeURIComponent(id)}/content`;
    }
    return fallback;
}

export async function getMediaBlob(storageKey: string) {
    return store.getItem<Blob>(storageKey);
}

export async function setMediaBlob(storageKey: string, blob: Blob) {
    await store.setItem(storageKey, blob);
    const url = URL.createObjectURL(blob);
    objectUrls.set(storageKey, url);
    return url;
}

export function deleteStoredMedia(keys: Iterable<string>, cacheOnly = false) {
    return deleteStoredFiles(keys, undefined, undefined, { store, objectUrls }, cacheOnly);
}

export async function cleanupUnusedMedia(usedData: unknown) {
    const usedKeys = usedData instanceof Set ? usedData : collectImageStorageKeys(usedData);
    const unused = (await store.keys()).filter(key => !usedKeys.has(key));
    await Promise.all(unused.map(key => store.removeItem(key)));
}

export { collectImageStorageKeys as collectMediaStorageKeys };

export function readVideoMeta(url: string) {
    return new Promise<{ width: number; height: number }>((resolve) => {
        const video = document.createElement("video");
        const done = () => resolve({ width: video.videoWidth || 1280, height: video.videoHeight || 720 });
        video.onloadedmetadata = done;
        video.onerror = done;
        video.src = url;
    });
}
