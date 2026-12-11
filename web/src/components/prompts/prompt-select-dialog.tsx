"use client";

import { Check, ImagePlus, Search } from "lucide-react";
import { type UIEvent, useEffect, useMemo, useRef, useState } from "react";
import { App, Empty, Input, Masonry, Modal, Spin, Tag } from "antd";

import { ALL_PROMPTS_OPTION, type Prompt } from "@/services/api/prompts";
import { cn } from "@/lib/utils";
import { PromptCard } from "./prompt-card";
import { usePromptList } from "./use-prompt-list";

const MASONRY_COLUMNS = { xs: 1, sm: 2, lg: 3 };
const MASONRY_STYLES = { item: { transitionProperty: "opacity" } };

export function PromptSelectDialog({ open, onOpenChange, onSelect, mode = "prompt", onSelectImage }: { open: boolean; onOpenChange: (open: boolean) => void; onSelect: (prompt: string) => void; mode?: "prompt" | "image"; onSelectImage?: (item: Prompt) => void }) {
    const { message } = App.useApp();
    const [keyword, setKeyword] = useState("");
    const [selectedTags, setSelectedTags] = useState<string[]>([]);
    const [selectedCategory, setSelectedCategory] = useState(ALL_PROMPTS_OPTION);
    const listRef = useRef<HTMLDivElement>(null);
    const masonryRef = useRef<{ nativeElement: HTMLDivElement }>(null);
    const filterKey = `${keyword}\0${selectedCategory}\0${selectedTags.join("\0")}`;
    const scrollRef = useRef({ top: { prompt: 0, image: 0 }, restoring: false, filterKey });
    const { query, items, tags: promptTags, categories: promptCategories } = usePromptList({ keyword, tags: selectedTags, category: selectedCategory, enabled: open });

    useEffect(() => {
        if (query.isSuccess && selectedCategory !== ALL_PROMPTS_OPTION && !promptCategories.includes(selectedCategory)) {
            setSelectedCategory(ALL_PROMPTS_OPTION);
        }
    }, [promptCategories, query.isSuccess, selectedCategory]);
    const toggleTag = (tag: string) => {
        if (tag === ALL_PROMPTS_OPTION) return setSelectedTags([]);
        setSelectedTags((items) => (items.includes(tag) ? items.filter((item) => item !== tag) : [...items, tag]));
    };
    const isImageMode = mode === "image";
    const visibleItems = useMemo(() => (isImageMode ? items.filter((item) => Boolean(item.coverUrl?.trim())) : items), [isImageMode, items]);
    const masonryItems = useMemo(() => visibleItems.map((item) => ({ key: item.id, data: item })), [visibleItems]);
    const selectItem = (item: Prompt) => {
        if (isImageMode) {
            if (!item.coverUrl?.trim()) return;
            onSelectImage?.(item);
        } else {
            onSelect(item.prompt);
        }
        onOpenChange(false);
    };

    useEffect(() => {
        if (query.isError) message.error(query.error instanceof Error ? query.error.message : "获取提示词失败");
    }, [message, query.error, query.isError]);

    const hasItems = visibleItems.length > 0;
    useEffect(() => {
        const list = listRef.current;
        const state = scrollRef.current;
        if (state.filterKey !== filterKey) {
            Object.assign(state, { top: { prompt: 0, image: 0 }, restoring: false, filterKey });
            if (list) list.scrollTop = 0;
            return;
        }
        const masonryEl = masonryRef.current?.nativeElement;
        const targetTop = state.top[mode];
        if (!open || !list || !hasItems || !masonryEl) return;
        state.restoring = true;
        let rafId = 0, observer: ResizeObserver | null = null;
        const stop = () => {
            state.restoring = false;
            window.cancelAnimationFrame(rafId);
            observer?.disconnect();
            list.removeEventListener("wheel", stop);
            list.removeEventListener("pointerdown", stop);
            window.removeEventListener("keydown", stop);
        };
        const sync = () => {
            if (!state.restoring || list.clientHeight <= 0 || masonryEl.offsetHeight <= 0) return;
            const changed = Math.abs(list.scrollTop - targetTop) > 1;
            if (changed) list.scrollTop = targetTop;
            if (list.scrollHeight - list.clientHeight >= targetTop - 1) {
                stop();
                if (changed) {
                    state.restoring = true;
                    rafId = window.requestAnimationFrame(() => { state.restoring = false; });
                }
            }
        };
        observer = new ResizeObserver(sync);
        observer.observe(masonryEl);
        list.addEventListener("wheel", stop, { once: true, passive: true });
        list.addEventListener("pointerdown", stop, { once: true, passive: true });
        window.addEventListener("keydown", stop, { once: true });
        sync();
        return stop;
    }, [filterKey, hasItems, mode, open]);

    const handleListScroll = (event: UIEvent<HTMLDivElement>) => {
        if (!open || scrollRef.current.restoring) return;
        const target = event.currentTarget;
        scrollRef.current.top[mode] = target.scrollTop;
        if (query.hasNextPage && !query.isFetchingNextPage && target.scrollTop + target.clientHeight >= target.scrollHeight - 160) void query.fetchNextPage();
    };

    return (
        <Modal title={isImageMode ? "从提示词库选择图片" : "提示词库"} open={open} onCancel={() => onOpenChange(false)} footer={null} width={1040} centered transitionName="ant-fade">
            <div data-canvas-no-zoom onWheelCapture={(event) => event.stopPropagation()}>
                <div className="mx-auto max-w-2xl">
                    <Input size="large" prefix={<Search className="size-4 text-stone-400" />} value={keyword} onChange={(event) => setKeyword(event.target.value)} placeholder="按标题查询" />
                </div>
                <div className="mt-5 grid gap-3">
                    <div className="grid gap-2 sm:grid-cols-[56px_minmax(0,1fr)] sm:items-start">
                        <div className="pt-2 text-xs font-medium text-stone-500 dark:text-stone-400">分类</div>
                        <div className="flex flex-wrap gap-2">
                            {promptCategories.map((category) => (
                                <Tag.CheckableTag key={category} checked={selectedCategory === category} className={cn("prompt-filter-tag", selectedCategory === category && "is-active")} onChange={() => setSelectedCategory(category)}>
                                    {category}
                                </Tag.CheckableTag>
                            ))}
                        </div>
                    </div>
                    <div className="grid gap-2 sm:grid-cols-[56px_minmax(0,1fr)] sm:items-start">
                        <div className="pt-2 text-xs font-medium text-stone-500 dark:text-stone-400">标签</div>
                        <div className="thin-scrollbar flex max-h-[112px] flex-wrap gap-2 overflow-y-auto pr-1">
                            {promptTags.map((tag) => {
                                const active = tag === ALL_PROMPTS_OPTION ? selectedTags.length === 0 : selectedTags.includes(tag);
                                return (
                                    <Tag.CheckableTag key={tag} checked={active} className={cn("prompt-filter-tag", active && "is-active")} onChange={() => toggleTag(tag)}>
                                        {tag}
                                    </Tag.CheckableTag>
                                );
                            })}
                        </div>
                    </div>
                </div>
                <div ref={listRef} className="thin-scrollbar mt-6 max-h-[520px] overflow-y-auto pr-2 [overflow-anchor:none]" data-canvas-no-zoom onScroll={handleListScroll} onWheelCapture={(event) => event.stopPropagation()}>
                    {query.isLoading ? (
                        <div className="flex h-40 items-center justify-center">
                            <Spin />
                        </div>
                    ) : null}
                    {visibleItems.length > 0 ? (
                        <Masonry
                            ref={masonryRef}
                            styles={MASONRY_STYLES}
                            columns={MASONRY_COLUMNS}
                            gutter={20}
                            fresh
                            items={masonryItems}
                            itemRender={({ data }) => (
                                <PromptCard
                                    item={data}
                                    coverClassName="block h-auto w-full"
                                    onOpen={() => selectItem(data)}
                                    onCopy={() => selectItem(data)}
                                    actionLabel={isImageMode ? "插入图片" : "使用此提示词"}
                                    actionIcon={isImageMode ? <ImagePlus className="size-3.5" /> : <Check className="size-3.5" />}
                                    actionType="primary"
                                />
                            )}
                        />
                    ) : null}
                    {!query.isLoading && visibleItems.length === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={isImageMode ? "没有找到带图片的提示词" : "没有找到匹配的提示词"} className="py-8" /> : null}
                    {query.isFetchingNextPage ? (
                        <div className="py-4 text-center">
                            <Spin size="small" />
                        </div>
                    ) : null}
                </div>
            </div>
        </Modal>
    );
}
