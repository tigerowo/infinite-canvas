import { apiDelete, apiGet, apiPost } from "@/services/api/request";

export function mediaLogCopy<T>(input: T, large = false): T {
    return JSON.parse(JSON.stringify(input, function (this: { storageKey?: string; kind?: string }, key, value) {
        if (key === "localOwner") return undefined;
        if (key === "inlineData" && typeof value?.data === "string") {
            try { if (atob(value.data).length) return { ...value, data: "[redacted]" }; } catch {}
        }
        if (typeof value !== "string" || /^(prompt|negativePrompt|title|text)$/.test(key)) return value;
        if (this.storageKey && /^(url|dataUrl|image_url|video_url)$/.test(key) && /^(data|blob):/i.test(value)) return "";
        if (!large && this.kind && !this.storageKey && (key === "dataUrl" || key === "url")) return value;
        if (large && value.length > 2048 && /^[A-Za-z0-9+/=]+$/.test(value.slice(0, 200))) return "[redacted]";
        if (value.includes("inlineData") || value.includes("\\/")) {
            const start = value.search(/\{|\[\s*[\[{"]/);
            if (start >= 0) try {
                const end = value.lastIndexOf(value[start] === "[" ? "]" : "}") + 1;
                value = value.slice(0, start) + JSON.stringify(mediaLogCopy(JSON.parse(value.slice(start, end)), large)) + value.slice(end);
            } catch {}
        }
        return value.includes(";") ? value.replace(/data:[^,\s"]+;base64,([a-z0-9+/]+={0,2})/gi, (raw: string, body: string) => {
            try { return atob(body).length ? "[redacted]" : raw; } catch { return raw; }
        }) : value;
    }));
}

export function saveStudioInputs(token: string, session: string, held: string[] | undefined, removed: string[], elements?: { client: string; held: string[] }) {
    return apiPost<string[] | null>("/api/v1/files/inputs", { session, held, removed, elements }, token);
}

export async function reconcileGenerationLogs<T extends {
    id: string; status: string; localOwner?: string; task?: { id?: string };
    images?: { storageKey?: string }[]; video?: { storageKey?: string };
}>(token: string, kind: "images" | "videos", remote: T[], local: T[], merge: (remote: T[], local: T[]) => Promise<T[]>, serialize: (log: T) => T) {
    const ids = new Map(remote.map(log => [log.id, log]));
    const recovered = local.filter(log => {
        const pending = ids.get(log.id);
        return log.localOwner && log.status === "成功" && pending?.status === "生成中" &&
            log.task?.id && log.task.id === pending.task?.id && (log.video?.storageKey || log.images?.some(image => image.storageKey));
    });
    if (recovered.length) {
        for (const log of recovered) ids.set(log.id, log);
        const save = kind === "images" ? saveImageGenerationLogs : saveVideoGenerationLogs;
        void save(token, recovered.map(serialize)).catch(() => undefined);
    }
    const merged = await merge([...ids.values()], local);
    if (merged.every(log => ids.has(log.id))) return merged;
    const deleted = new Set(await apiGet<string[]>("/api/v1/generation-logs/" + kind, { deleted: 1 }, token).catch(() => []));
    return merged.filter(log => ids.has(log.id) || !(deleted.has(log.id) || deleted.has(log.task?.id || "")));
}

export async function fetchVideoGenerationLogs<T>(token: string) {
    return apiGet<T[]>("/api/v1/generation-logs/videos", undefined, token);
}

export async function saveVideoGenerationLogs<T>(token: string, logs: T[]) {
    return apiPost<T[]>("/api/v1/generation-logs/videos", { logs: mediaLogCopy(logs) }, token);
}

export async function deleteVideoGenerationLog(token: string, id: string) {
    return apiDelete<{ deleted: boolean }>(`/api/v1/generation-logs/videos/${encodeURIComponent(id)}`, token);
}

export async function deleteVideoGenerationLogs(token: string, ids: string[], inputs?: { session: string; held: string[] }) {
    return apiPost<{ deleted: boolean }>("/api/v1/generation-logs/videos/delete", { ids, inputs }, token);
}

export async function fetchImageGenerationLogs<T>(token: string) {
    return apiGet<T[]>("/api/v1/generation-logs/images", undefined, token);
}

export async function saveImageGenerationLogs<T>(token: string, logs: T[]) {
    return apiPost<T[]>("/api/v1/generation-logs/images", { logs: mediaLogCopy(logs) }, token);
}

export async function deleteImageGenerationLogs(token: string, ids: string[], inputs?: { session: string; held: string[] }) {
    return apiPost<{ deleted: boolean }>("/api/v1/generation-logs/images/delete", { ids, inputs }, token);
}


