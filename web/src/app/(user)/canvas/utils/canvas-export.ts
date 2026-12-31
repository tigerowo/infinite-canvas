import { saveAs } from "file-saver";

import { createZip } from "@/lib/zip";
import { downloadRemoteMedia, getMediaBlob } from "@/services/file-storage";
import { getImageBlob } from "@/services/image-storage";
import { useUserStore } from "@/stores/use-user-store";
import type { CanvasExportAsset, CanvasExportFile } from "../export-types";
import { useCanvasStore, type CanvasProjectEntry } from "../stores/use-canvas-store";
import { CanvasNodeType, type CanvasNodeData } from "../types";
import { isCanvasImageNodeType } from "./canvas-panorama";

export async function exportCanvasProjects(projects: CanvasProjectEntry[], fileName = "无限画布") {
    const zipFiles: { name: string; data: BlobPart }[] = [];
    const token = useUserStore.getState().token;
    const loaded = await useCanvasStore.getState().loadProjects(projects);
    const exportedProjects = await Promise.all(
        loaded.map(async project => {
            const files: CanvasExportAsset[] = [];
            await Promise.all(
                [...collectStorageKeys(project)].map(async (storageKey) => {
                    const blob = storageKey.startsWith("image:") ? await getImageBlob(storageKey) : await getMediaBlob(storageKey);
                    if (!blob) return;
                    const path = `projects/${project.id}/files/${safeFileName(storageKey)}.${fileExtension(blob.type, storageKey)}`;
                    files.push({ storageKey, path, mimeType: blob.type || "application/octet-stream", bytes: blob.size });
                    zipFiles.push({ name: path, data: blob });
                }),
            );
            return { project, files };
        }),
    );

    const data: CanvasExportFile = { app: "infinite-canvas", version: 3, exportedAt: new Date().toISOString(), projects: exportedProjects };
    const zip = await createZip([{ name: "projects.json", data: JSON.stringify(data, null, 2) }, ...zipFiles]);
    if (token !== useUserStore.getState().token) throw new Error("登录状态已变化");
    saveAs(zip, `${safeFileName(fileName)}.zip`);
}

export async function exportCanvasGroupFiles(group: CanvasNodeData, nodes: CanvasNodeData[]) {
    const targets = nodes.filter((node) => node.metadata?.groupId === group.id && node.metadata?.content && (isCanvasImageNodeType(node.type) || node.type === CanvasNodeType.Video || node.type === CanvasNodeType.Audio));
    if (!targets.length) return;
    const used = new Set<string>();
    const files = (
        await Promise.all(
            targets.map(async (node) => {
                const key = node.metadata?.storageKey;
                const isImage = isCanvasImageNodeType(node.type);
                const blob = (key ? await (isImage ? getImageBlob(key) : getMediaBlob(key)).catch(() => null) : null) || (await downloadRemoteMedia(node.metadata!.content!).catch(() => null));
                if (!blob) return null;
                const mime = (blob.type || node.metadata?.mimeType || "").toLowerCase();
                const ext = isImage ? fileExtension(mime, "image:") : node.type === CanvasNodeType.Video ? (mime.includes("webm") ? "webm" : "mp4") : mime.includes("wav") ? "wav" : "mp3";
                const raw = safeFileName(node.title?.trim() || `${node.type}-${node.id}`);
                const base = /\.(png|jpe?g|webp|gif|bmp|avif|mp4|webm|mov|mkv|mp3|wav|ogg|aac|flac|opus|m4a|pcm)$/i.test(raw) ? raw : `${raw}.${ext}`;
                let name = base;
                for (let i = 2; used.has(name.toLowerCase()); i += 1) name = base.replace(/(\.[^.]+)$/, ` (${i})$1`);
                used.add(name.toLowerCase());
                return { name, data: blob };
            }),
        )
    ).filter((item): item is { name: string; data: Blob } => Boolean(item));
    if (files.length) saveAs(await createZip(files), `${safeFileName(group.title?.trim() || "组")}.zip`);
}

function collectStorageKeys(value: unknown, keys = new Set<string>()) {
    if (!value || typeof value !== "object") return keys;
    if ("storageKey" in value && typeof value.storageKey === "string" && value.storageKey.includes(":")) keys.add(value.storageKey);
    Object.values(value).forEach((item) => (Array.isArray(item) ? item.forEach((child) => collectStorageKeys(child, keys)) : collectStorageKeys(item, keys)));
    return keys;
}

function safeFileName(value: string) {
    return value.replace(/[\\/:*?"<>|]/g, "_");
}

function fileExtension(mimeType: string, storageKey: string) {
    if (mimeType.includes("png")) return "png";
    if (mimeType.includes("jpeg")) return "jpg";
    if (mimeType.includes("webp")) return "webp";
    if (mimeType.includes("gif")) return "gif";
    if (mimeType.includes("mp4")) return "mp4";
    if (mimeType.includes("webm")) return "webm";
    return storageKey.startsWith("image:") ? "png" : "bin";
}
