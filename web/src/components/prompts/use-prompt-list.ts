"use client";

import { useMemo } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";

import { ALL_PROMPTS_OPTION, fetchPrompts, type Prompt, type PromptListResponse } from "@/services/api/prompts";
import { useLocalPromptSourceStore } from "@/stores/use-local-prompt-source-store";
import { useUserStore } from "@/stores/use-user-store";

export const PROMPT_PAGE_SIZE = 20;

type PromptCursor = { page: number; li: number; buf: Prompt[]; done: boolean; total: number };
type PromptPage = PromptListResponse & { next?: PromptCursor };

const INIT: PromptCursor = { page: 1, li: 0, buf: [], done: false, total: 0 };
const promptTime = (item: Prompt) => Date.parse(item.updatedAt || item.createdAt) || 0;
const nextPage = (page: number, count: number, total: number) => (count > 0 && (page - 1) * PROMPT_PAGE_SIZE + count < total ? { ...INIT, page: page + 1 } : undefined);

function filterLocalPrompts(items: Prompt[], keyword: string, tags: string[], category: string) {
    const kw = keyword.trim().toLowerCase();
    return items.filter((item) => {
        if (category !== ALL_PROMPTS_OPTION && item.category !== category) return false;
        if (tags.length && !tags.some((tag) => item.tags.includes(tag))) return false;
        return !kw || item.title.toLowerCase().includes(kw) || item.prompt.toLowerCase().includes(kw);
    });
}

const uniqueStrings = (values: string[]) => Array.from(new Set(values.filter(Boolean)));

export function usePromptList({ keyword, tags, category, enabled = true }: { keyword: string; tags: string[]; category: string; enabled?: boolean }) {
    const isLoggedIn = useUserStore((s) => Boolean(s.token && s.user));
    const isUserReady = useUserStore((s) => s.isReady);
    const hasHydrated = useLocalPromptSourceStore((s) => s.hasHydrated);
    const hiddenBuiltIn = useLocalPromptSourceStore((s) => s.hiddenBuiltIn);
    const customSources = useLocalPromptSourceStore((s) => s.customSources);
    const cachedItems = useLocalPromptSourceStore((s) => s.cachedItems);
    const cacheVersion = useLocalPromptSourceStore((s) => s.cacheVersion);
    const ready = isUserReady && (isLoggedIn || hasHydrated);
    const enabledCustom = useMemo(() => customSources.filter((s) => s.enabled), [customSources]);
    const localItems = useMemo(
        () => enabledCustom.flatMap((s) => cachedItems[s.id] || []).sort((a, b) => promptTime(b) - promptTime(a)),
        [cachedItems, enabledCustom],
    );
    const localKey = isLoggedIn ? "remote" : JSON.stringify([hiddenBuiltIn, enabledCustom.map((s) => [s.id, s.name]), cacheVersion]);

    const query = useInfiniteQuery({
        queryKey: ["prompts", isLoggedIn, localKey, keyword, tags, category],
        queryFn: async ({ pageParam }): Promise<PromptPage> => {
            if (isLoggedIn || (hiddenBuiltIn.length === 0 && enabledCustom.length === 0)) {
                const res = await fetchPrompts({ keyword, tag: tags, category, page: pageParam.page, pageSize: PROMPT_PAGE_SIZE });
                return { ...res, next: nextPage(pageParam.page, res.items.length, res.total) };
            }
            const customNames = enabledCustom.map((s) => s.name);
            if (category !== ALL_PROMPTS_OPTION && customNames.includes(category)) {
                const withoutTags = filterLocalPrompts(localItems, keyword, [], category);
                const filtered = filterLocalPrompts(localItems, keyword, tags, category);
                const meta = pageParam.li === 0 ? await fetchPrompts({ exclude: hiddenBuiltIn, page: 1, pageSize: 1 }).catch(() => null) : null;
                const items = filtered.slice(pageParam.li, pageParam.li + PROMPT_PAGE_SIZE);
                return {
                    items,
                    tags: uniqueStrings(withoutTags.flatMap((i) => i.tags)),
                    categories: uniqueStrings([...(meta?.categories || []), ...customNames]),
                    total: filtered.length,
                    next: items.length > 0 && pageParam.li + items.length < filtered.length ? { ...INIT, li: pageParam.li + items.length } : undefined,
                };
            }
            if (category !== ALL_PROMPTS_OPTION) {
                const backend = await fetchPrompts({ keyword, tag: tags, category, exclude: hiddenBuiltIn, page: pageParam.page, pageSize: PROMPT_PAGE_SIZE });
                return { ...backend, categories: uniqueStrings([...backend.categories, ...customNames]), next: nextPage(pageParam.page, backend.items.length, backend.total) };
            }
            const localFiltered = filterLocalPrompts(localItems, keyword, tags, ALL_PROMPTS_OPTION);
            const localTags = uniqueStrings(filterLocalPrompts(localItems, keyword, [], ALL_PROMPTS_OPTION).flatMap((i) => i.tags));
            let { page, li, done, total } = pageParam;
            const buf = [...pageParam.buf];
            const refill = async (): Promise<PromptListResponse | null> => {
                if (buf.length > 0 || done) return null;
                const res = await fetchPrompts({ keyword, tag: tags, category, exclude: hiddenBuiltIn, page, pageSize: PROMPT_PAGE_SIZE });
                total = res.total;
                if (res.items.length < PROMPT_PAGE_SIZE || (page - 1) * PROMPT_PAGE_SIZE + res.items.length >= res.total) done = true;
                page += 1;
                buf.push(...res.items);
                return res;
            };
            const firstBackend = await refill();
            const items: Prompt[] = [];
            while (items.length < PROMPT_PAGE_SIZE) {
                if (buf.length === 0 && !done) await refill();
                const localItem = localFiltered[li];
                const backendItem = buf[0];
                if (!localItem && !backendItem) break;
                if (!backendItem || (localItem && promptTime(localItem) > promptTime(backendItem))) {
                    items.push(localFiltered[li++]);
                } else {
                    items.push(buf.shift()!);
                }
            }
            const hasMore = li < localFiltered.length || buf.length > 0 || !done;
            return {
                items,
                tags: uniqueStrings([...localTags, ...(firstBackend?.tags || [])]),
                categories: uniqueStrings([...(firstBackend?.categories || []), ...customNames]),
                total: localFiltered.length + total,
                next: hasMore ? { page, li, buf, done, total } : undefined,
            };
        },
        initialPageParam: INIT,
        getNextPageParam: (lastPage) => lastPage.next,
        enabled: enabled && ready,
    });
    const firstPage = query.data?.pages[0];
    return {
        query: enabled && !ready ? { ...query, isLoading: true } : query,
        items: useMemo(() => query.data?.pages.flatMap((page) => page.items) || [], [query.data?.pages]),
        tags: useMemo(() => [ALL_PROMPTS_OPTION, ...(firstPage?.tags || [])], [firstPage?.tags]),
        categories: useMemo(() => [ALL_PROMPTS_OPTION, ...(firstPage?.categories || [])], [firstPage?.categories]),
        total: firstPage?.total || 0,
    };
}
