"use client";

import { nanoid } from "nanoid";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { localForageStorage } from "@/lib/localforage-storage";
import type { Prompt } from "@/services/api/prompts";

export type LocalPromptSource = {
    id: string;
    name: string;
    sourceUrl: string;
    homepage: string;
    fieldMap?: Record<string, string>;
    enabled: boolean;
};

type LocalPromptSourceStore = {
    hiddenBuiltIn: string[];
    customSources: LocalPromptSource[];
    cachedItems: Record<string, Prompt[]>;
    errors: Record<string, string>;
    cacheVersion: number;
    hasHydrated: boolean;
    setHasHydrated: (value: boolean) => void;
    toggleBuiltIn: (category: string, visible: boolean) => void;
    saveCustomSource: (source: Partial<LocalPromptSource>) => LocalPromptSource;
    removeCustomSource: (id: string) => void;
    toggleCustomSource: (id: string, enabled: boolean) => void;
    refreshCustomSource: (source: LocalPromptSource) => Promise<number>;
};

function valueByPath(root: unknown, path?: string): unknown {
    if (!path?.trim()) return undefined;
    let cur: unknown = root;
    for (const part of path.trim().split(".")) {
        const key = part.trim();
        if (!key) continue;
        if (!cur || typeof cur !== "object") return undefined;
        cur = (cur as Record<string, unknown>)[key];
    }
    return cur;
}

function pickString(row: unknown, ...keys: (string | undefined)[]): string {
    for (const key of keys) {
        if (!key?.trim()) continue;
        const v = valueByPath(row, key);
        if (typeof v === "string" && v.trim()) return v.trim();
        if (typeof v === "number" && Number.isFinite(v)) return String(v);
    }
    return "";
}

function pickTags(row: unknown, ...keys: (string | undefined)[]): string[] {
    for (const key of keys) {
        if (!key?.trim()) continue;
        const v = valueByPath(row, key);
        if (Array.isArray(v)) {
            const list = v.filter((x): x is string => typeof x === "string").map((s) => s.trim()).filter(Boolean);
            if (list.length) return list;
        } else if (typeof v === "string" && v.trim()) {
            return v.trim().split(/\s*[,，/|、]\s*/).map((s) => s.trim()).filter(Boolean);
        }
    }
    return [];
}

function normalizeTime(raw: string): string {
    if (!raw) return "";
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? raw : d.toISOString();
}

function resolveUrl(baseUrl: string, target: string): string {
    if (!target) return "";
    try {
        return new URL(target, baseUrl).toString();
    } catch {
        return target;
    }
}

export async function fetchJSONPrompts(source: LocalPromptSource, prevItems: Prompt[] = []): Promise<Prompt[]> {
    const url = source.sourceUrl.trim();
    if (!url.startsWith("http://") && !url.startsWith("https://")) throw new Error("JSON 地址必须以 http:// 或 https:// 开头");
    let res: Response;
    try {
        res = await fetch(url, { cache: "no-store" });
    } catch {
        throw new Error("拉取失败：请检查网络或确认目标地址支持 CORS 跨域");
    }
    if (!res.ok) throw new Error(`拉取失败（HTTP ${res.status}）`);
    let decoded: unknown;
    try {
        decoded = await res.json();
    } catch {
        throw new Error("JSON 解析失败");
    }
    const fm = source.fieldMap || {};
    const list = fm.listPath?.trim() ? valueByPath(decoded, fm.listPath) : decoded;
    if (!Array.isArray(list)) throw new Error("JSON 格式错误：未找到数组节点（对象根节点请配置 listPath）");
    const now = new Date().toISOString();
    const prevTimes = new Map(prevItems.map((p) => [p.id, [p.createdAt, p.updatedAt] as const]));
    const seen = new Set<string>();
    const items: Prompt[] = [];
    list.forEach((row, idx) => {
        const title = pickString(row, fm.title, "title", "title_cn", "title_en", "name");
        const prompt = pickString(row, fm.prompt, "prompt", "text", "content");
        if (!title || !prompt) return;
        const rawId = pickString(row, "id") || String(idx + 1).padStart(3, "0");
        let id = `local-${source.id}-${rawId}`;
        if (seen.has(id)) id = `${id}-${idx + 1}`;
        seen.add(id);
        const coverUrl = resolveUrl(url, pickString(row, fm.coverUrl, "coverUrl", "cover_url", "image", "primary_image_url"));
        const preview = pickString(row, fm.preview, "preview", "description", "note") || (coverUrl ? `![](${coverUrl})` : "");
        const rawCreated = normalizeTime(pickString(row, fm.createdAt, "createdAt", "created_at", "added_at"));
        const rawUpdated = normalizeTime(pickString(row, "updatedAt", "updated_at"));
        const prev = !rawCreated && !rawUpdated ? prevTimes.get(id) : undefined;
        const createdAt = rawCreated || rawUpdated || prev?.[0] || prev?.[1] || now;
        const updatedAt = rawUpdated || rawCreated || prev?.[1] || prev?.[0] || now;
        items.push({ id, title, coverUrl, prompt, tags: pickTags(row, fm.tags, "tags", "category_cn", "category"), category: source.name, githubUrl: source.homepage || "", preview, createdAt, updatedAt });
    });
    if (!items.length) throw new Error("未解析到有效提示词，请检查 JSON 数据或字段映射");
    return items;
}

export const useLocalPromptSourceStore = create<LocalPromptSourceStore>()(
    persist(
        (set, get) => ({
            hiddenBuiltIn: [],
            customSources: [],
            cachedItems: {},
            errors: {},
            cacheVersion: 0,
            hasHydrated: false,
            setHasHydrated: (hasHydrated) => set({ hasHydrated }),
            toggleBuiltIn: (category, visible) =>
                set((s) => ({ hiddenBuiltIn: visible ? s.hiddenBuiltIn.filter((c) => c !== category) : Array.from(new Set([...s.hiddenBuiltIn, category])) })),
            saveCustomSource: (input) => {
                const next: LocalPromptSource = {
                    id: input.id?.trim() || nanoid(),
                    name: input.name?.trim() || "",
                    sourceUrl: input.sourceUrl?.trim() || "",
                    homepage: input.homepage?.trim() || "",
                    fieldMap: input.fieldMap,
                    enabled: input.enabled ?? true,
                };
                const prev = get().customSources.find((item) => item.id === next.id);
                const sourceChanged = Boolean(prev && (prev.sourceUrl !== next.sourceUrl || JSON.stringify(prev.fieldMap || {}) !== JSON.stringify(next.fieldMap || {})));
                set((s) => {
                    const nextCache = { ...s.cachedItems };
                    const nextErrors = { ...s.errors };
                    if (sourceChanged) delete nextErrors[next.id];
                    if (sourceChanged && !next.enabled) delete nextCache[next.id];
                    else if (nextCache[next.id]) nextCache[next.id] = nextCache[next.id].map((p) => ({ ...p, category: next.name, githubUrl: next.homepage }));
                    return {
                        customSources: prev ? s.customSources.map((item) => (item.id === next.id ? next : item)) : [...s.customSources, next],
                        cachedItems: nextCache,
                        errors: nextErrors,
                        cacheVersion: s.cacheVersion + 1,
                    };
                });
                return next;
            },
            removeCustomSource: (id) =>
                set((s) => {
                    const { [id]: _, ...restItems } = s.cachedItems;
                    const { [id]: __, ...restErrors } = s.errors;
                    return { customSources: s.customSources.filter((item) => item.id !== id), cachedItems: restItems, errors: restErrors, cacheVersion: s.cacheVersion + 1 };
                }),
            toggleCustomSource: (id, enabled) => set((s) => ({ customSources: s.customSources.map((item) => (item.id === id ? { ...item, enabled } : item)) })),
            refreshCustomSource: async (source) => {
                try {
                    const items = await fetchJSONPrompts(source, get().cachedItems[source.id]);
                    set((s) => {
                        const { [source.id]: _, ...restErrors } = s.errors;
                        return { cachedItems: { ...s.cachedItems, [source.id]: items }, errors: restErrors, cacheVersion: s.cacheVersion + 1 };
                    });
                    return items.length;
                } catch (error) {
                    const msg = error instanceof Error ? error.message : "拉取失败";
                    set((s) => ({ errors: { ...s.errors, [source.id]: msg } }));
                    throw error;
                }
            },
        }),
        {
            name: "infinite-canvas:local_prompt_sources",
            storage: createJSONStorage(() => localForageStorage),
            partialize: (s) => ({ hiddenBuiltIn: s.hiddenBuiltIn, customSources: s.customSources, cachedItems: s.cachedItems }),
            onRehydrateStorage: () => (state) => state?.setHasHydrated(true),
        },
    ),
);
