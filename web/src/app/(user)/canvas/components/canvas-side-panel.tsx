"use client";

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { useParams } from "next/navigation";
import { Empty, Input, Pagination, Select, Spin } from "antd";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { BookOpen, ChevronRight, Clapperboard, FileText, Group, Image as ImageIcon, ImagePlus, Music2, Plus, Search, Settings2, Type, Video } from "lucide-react";
import { motion } from "motion/react";

import { AssetFormModal } from "@/components/assets/asset-form-modal";
import { PromptDetailDialog } from "@/components/prompts/prompt-detail-dialog";
import { useCopyText } from "@/hooks/use-copy-text";
import { canvasThemes, type CanvasTheme } from "@/lib/canvas-theme";
import { cn } from "@/lib/utils";
import { fetchAssetLibrary, type AssetLibraryItem } from "@/services/api/assets";
import { fetchPromptCategories, fetchPrompts, type Prompt } from "@/services/api/prompts";
import { previewUrlFor, subscribeImagePreviews } from "@/services/image-storage";
import { useAssetStore, type Asset } from "@/stores/use-asset-store";
import { useLocalPromptSourceStore, type LocalPromptSource } from "@/stores/use-local-prompt-source-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";

import { CanvasNodeType, type CanvasNodeData } from "../types";
import { isCanvasImageNodeType } from "../utils/canvas-panorama";
import type { InsertAssetPayload } from "./asset-picker-modal";

export const CANVAS_ASSET_DRAG_TYPE = "application/x-infinite-canvas-asset";

const PANEL_MOTION_SECONDS = 0.5;
const PANEL_EASE = [0.22, 1, 0.36, 1] as const;
const PANEL_MIN_WIDTH = 220;
const PANEL_MAX_WIDTH = 480;
const ASSET_PAGE_SIZE = 12;
const PROMPT_BATCH_SIZE = 30;
const PROMPT_CACHE_TIME = 24 * 60 * 60 * 1000;
const EMPTY_STRINGS: string[] = [];
const EMPTY_PROMPTS: Prompt[] = [];

type PanelTab = "canvas" | "assets" | "prompts";

type Props = {
    nodes: CanvasNodeData[];
    selectedNodeIds: Set<string>;
    open: boolean;
    width: number;
    onWidthChange: (width: number) => void;
    onFocusNode: (nodeId: string) => void;
    onAssetDragStart: (payload: InsertAssetPayload) => void;
    onAssetDragEnd: () => void;
    onInsertAsset: (payload: InsertAssetPayload) => void;
};

const NODE_TYPE_ICON = {
    [CanvasNodeType.Image]: ImageIcon,
    [CanvasNodeType.Panorama]: ImageIcon,
    [CanvasNodeType.Video]: Video,
    [CanvasNodeType.Audio]: Music2,
    [CanvasNodeType.Text]: Type,
    [CanvasNodeType.Config]: Settings2,
    [CanvasNodeType.Director]: Clapperboard,
    [CanvasNodeType.Group]: Group,
};

const NODE_TYPE_LABEL = {
    [CanvasNodeType.Image]: "图片",
    [CanvasNodeType.Panorama]: "全景图",
    [CanvasNodeType.Video]: "视频",
    [CanvasNodeType.Audio]: "音频",
    [CanvasNodeType.Text]: "文本",
    [CanvasNodeType.Config]: "生成配置",
    [CanvasNodeType.Director]: "导演台",
    [CanvasNodeType.Group]: "组",
};

const NODE_FILTER_OPTIONS = [
    { label: "全部", value: "all" },
    { label: "图片", value: CanvasNodeType.Image },
    { label: "全景图", value: CanvasNodeType.Panorama },
    { label: "文本", value: CanvasNodeType.Text },
    { label: "配置", value: CanvasNodeType.Config },
    { label: "视频", value: CanvasNodeType.Video },
    { label: "音频", value: CanvasNodeType.Audio },
    { label: "导演台", value: CanvasNodeType.Director },
    { label: "组", value: CanvasNodeType.Group },
];

const ASSET_TYPE_OPTIONS = [
    { label: "全部", value: "" },
    { label: "文本", value: "text" },
    { label: "图片", value: "image" },
    { label: "视频", value: "video" },
    { label: "音频", value: "audio" },
];

const STATUS_COLOR: Record<string, string> = {
    success: "#22c55e",
    loading: "#f59e0b",
    error: "#ef4444",
};

export function CanvasSidePanel({ nodes, selectedNodeIds, open, width, onWidthChange, onFocusNode, onAssetDragStart, onAssetDragEnd, onInsertAsset }: Props) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const [tab, setTab] = useState<PanelTab>("canvas");
    const [mounted, setMounted] = useState(open);
    const [closing, setClosing] = useState(false);
    const [resizing, setResizing] = useState(false);

    useEffect(() => {
        if (open) {
            setMounted(true);
            setClosing(false);
            return;
        }
        setClosing(true);
        const timer = window.setTimeout(() => {
            setMounted(false);
            setClosing(false);
        }, PANEL_MOTION_SECONDS * 1000);
        return () => window.clearTimeout(timer);
    }, [open]);

    const startResize = (event: ReactPointerEvent<HTMLButtonElement>) => {
        event.preventDefault();
        const startX = event.clientX;
        const startWidth = width;
        const onMove = (moveEvent: PointerEvent) => onWidthChange(Math.min(PANEL_MAX_WIDTH, Math.max(PANEL_MIN_WIDTH, startWidth + moveEvent.clientX - startX)));
        const onUp = () => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            setResizing(false);
        };
        setResizing(true);
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
    };

    if (!mounted) return null;

    return (
        <motion.div
            className="relative z-[60] flex h-full shrink-0"
            initial={{ width: 0, opacity: 0 }}
            animate={{ width: open ? width + 1 : 0, opacity: open ? 1 : 0 }}
            transition={{ duration: resizing ? 0 : PANEL_MOTION_SECONDS, ease: PANEL_EASE }}
            style={{ overflow: "clip", pointerEvents: closing ? "none" : undefined }}
        >
            <motion.aside
                className="relative flex h-full shrink-0 flex-col overflow-hidden border-r"
                initial={{ x: -48 }}
                animate={{ x: closing ? -28 : 0 }}
                transition={{ duration: resizing ? 0 : PANEL_MOTION_SECONDS, ease: PANEL_EASE }}
                style={{ width, background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}
                data-canvas-no-zoom
            >
                <div className="flex items-center gap-5 px-4 pt-3.5">
                    <PanelTabButton label="画布" active={tab === "canvas"} theme={theme} onClick={() => setTab("canvas")} />
                    <PanelTabButton label="资产" active={tab === "assets"} theme={theme} onClick={() => setTab("assets")} />
                    <PanelTabButton label="提示词库" active={tab === "prompts"} theme={theme} onClick={() => setTab("prompts")} />
                </div>
                <div className="mt-2 min-h-0 flex-1 overflow-hidden">
                    {tab === "canvas" ? (
                        <CanvasNodesTab nodes={nodes} selectedNodeIds={selectedNodeIds} onFocusNode={onFocusNode} theme={theme} />
                    ) : tab === "assets" ? (
                        <CanvasAssetsTab theme={theme} onAssetDragStart={onAssetDragStart} onAssetDragEnd={onAssetDragEnd} />
                    ) : (
                        <CanvasPromptsTab theme={theme} onInsert={onInsertAsset} />
                    )}
                </div>
                <button type="button" className="absolute inset-y-0 right-0 z-40 w-4 translate-x-1/2 cursor-col-resize" onPointerDown={startResize} aria-label="调整左侧面板宽度" />
            </motion.aside>
        </motion.div>
    );
}

function PanelTabButton({ label, active, theme, onClick }: { label: string; active: boolean; theme: CanvasTheme; onClick: () => void }) {
    return (
        <button type="button" onClick={onClick} className="relative pb-1.5 text-sm font-semibold transition-opacity" style={{ color: theme.node.text, opacity: active ? 1 : 0.45 }}>
            {label}
            {active ? <motion.span layoutId="sidePanelTabIndicator" className="absolute inset-x-0 -bottom-px h-0.5 rounded-full" style={{ background: theme.toolbar.activeText }} transition={{ type: "spring", stiffness: 500, damping: 34 }} /> : null}
        </button>
    );
}

const GAP = 6, INSET = 8, THUMB = 40, STEP = THUMB + 2 * INSET + GAP;
const noopSubscribe = () => () => {};

const NodeThumbnail = memo(function NodeThumbnail({ node, projectId, pool, visible }: { node: CanvasNodeData; projectId: string; pool: RefObject<HTMLImageElement[]>; visible: boolean }) {
    const { id, title, metadata } = node;
    const key = `canvas-node:${projectId}:${id}`, source = `${metadata?.primaryImageId || ""}:${metadata?.imageTaskResultId || ""}:${metadata?.storageKey || metadata?.content}`;
    const src = useSyncExternalStore(visible ? subscribeImagePreviews : noopSubscribe, () => (visible ? previewUrlFor(key, source) || metadata?.content : undefined), () => undefined);
    const slot = useRef<HTMLSpanElement>(null);
    useLayoutEffect(() => {
        if (!visible) return;
        const img = pool.current.pop() ?? new Image();
        img.className = "size-full object-cover";
        slot.current!.append(img);
        return () => {
            img.removeAttribute("src");
            img.remove();
            pool.current.push(img);
        };
    }, [pool, visible]);
    useLayoutEffect(() => {
        const img = slot.current!.firstElementChild as HTMLImageElement | null;
        if (!img || !src) return;
        if (img.alt !== title) img.alt = title;
        if (img.getAttribute("src") !== src) img.src = src;
    }, [src, title]);
    return <span ref={slot} className="grid size-10 shrink-0 place-items-center overflow-hidden rounded-md" />;
});

const CanvasNodesTab = memo(function CanvasNodesTab({ nodes, selectedNodeIds, onFocusNode, theme }: { nodes: CanvasNodeData[]; selectedNodeIds: Set<string>; onFocusNode: (nodeId: string) => void; theme: CanvasTheme }) {
    const projectId = useParams<{ id: string }>().id;
    const [keyword, setKeyword] = useState("");
    const [typeFilter, setTypeFilter] = useState<string>("all");
    const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
    const pool = useRef<HTMLImageElement[]>([]);
    const listRef = useRef<HTMLDivElement>(null);
    const selectedRef = useRef<HTMLButtonElement>(null);
    const [focusId, setFocusId] = useState<string>();
    const [{ height, unit }, setSize] = useState({ height: 0, unit: 1 });
    const measure = useCallback(() => {
        const height = listRef.current!.clientHeight;
        const unit = (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16) / 16;
        setSize((prev) => (prev.height === height && prev.unit === unit ? prev : { height, unit }));
    }, []);
    useLayoutEffect(measure, [measure]);
    const subscribe = useCallback((notify: () => void) => {
        const el = listRef.current!;
        const resize = new ResizeObserver(measure);
        resize.observe(el);
        el.addEventListener("scroll", notify, { passive: true });
        return () => { resize.disconnect(); el.removeEventListener("scroll", notify); };
    }, [measure]);

    const filtered = useMemo(() => {
        const query = keyword.trim().toLowerCase();
        return nodes.filter((node) => {
            if (typeFilter !== "all" && node.type !== typeFilter) return false;
            return !query || [node.title, NODE_TYPE_LABEL[node.type], node.metadata?.content, node.metadata?.prompt].filter(Boolean).join(" ").toLowerCase().includes(query);
        });
    }, [keyword, nodes, typeFilter]);
    const treeRows = useMemo(() => {
        const filteredIds = new Set(filtered.map((node) => node.id));
        const children = new Map<string, CanvasNodeData[]>(nodes.filter((node) => node.type === CanvasNodeType.Group).map((node) => [node.id, []]));
        filtered.forEach((node) => {
            const groupId = node.metadata?.groupId;
            if (groupId && groupId !== node.id) children.get(groupId)?.push(node);
        });
        return nodes.flatMap((node) => {
            if (node.metadata?.groupId && node.metadata.groupId !== node.id && children.has(node.metadata.groupId)) return [];
            if (node.type !== CanvasNodeType.Group) return filteredIds.has(node.id) ? [{ node, depth: 0, hasChildren: false }] : [];
            const groupChildren = children.get(node.id) || [];
            if (!filteredIds.has(node.id) && !groupChildren.length) return [];
            return [{ node, depth: 0, hasChildren: groupChildren.length > 0 }, ...(collapsedGroups.has(node.id) ? [] : groupChildren.map((child) => ({ node: child, depth: 1, hasChildren: false })))];
        });
    }, [collapsedGroups, filtered, nodes]);

    const maxScroll = treeRows.length ? Math.max(0, (treeRows.length * STEP + GAP) * unit - height) : 0;
    const getRange = useMemo(() => {
        let range = { first: 0, end: 0 };
        return () => {
            const y = Math.max(0, Math.min(listRef.current?.scrollTop ?? 0, maxScroll));
            const first = Math.floor((y / unit - INSET - THUMB) / STEP) + 1;
            const end = height ? Math.ceil(((y + height) / unit - INSET) / STEP) : 0;
            if (first !== range.first || end !== range.end) range = { first, end };
            return range;
        };
    }, [height, maxScroll, unit]);
    const { first, end } = useSyncExternalStore(subscribe, getRange, getRange);

    const selectedId = selectedNodeIds.values().next().value;
    const byId = useMemo(() => new Map(treeRows.map(({ node }, i) => [node.id, i])), [treeRows]);
    const selected = selectedId ? byId.get(selectedId) : undefined;
    const focus = focusId ? byId.get(focusId) : undefined;
    const indices = treeRows.length ? new Set([0, treeRows.length - 1]) : null;
    if (indices) {
        if (selected !== undefined) indices.add(selected);
        if (focus !== undefined) indices.add(Math.max(0, focus - 1)).add(focus).add(Math.min(treeRows.length - 1, focus + 1));
        for (let i = Math.max(0, first - 1); i < Math.min(treeRows.length, end + 1); i++) indices.add(i);
    }

    useEffect(() => {
        selectedRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }, [selectedNodeIds]);

    return (
        <div className="flex h-full flex-col">
            <div className="flex items-center gap-2 px-3 pb-2.5 pt-1">
                <span className="text-xs font-medium opacity-60">画布元素</span>
                <span className="text-xs opacity-35">{nodes.length}</span>
                <Select size="small" variant="borderless" className="w-auto" popupMatchSelectWidth={false} value={typeFilter} onChange={setTypeFilter} options={NODE_FILTER_OPTIONS} />
            </div>
            <div className="px-3 pb-2.5">
                <Input size="small" allowClear prefix={<Search className="size-3.5 text-stone-400" />} placeholder="搜索节点" value={keyword} onChange={(event) => setKeyword(event.target.value)} />
            </div>
            <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
                {indices ? (
                    <div className="relative" style={{ height: `${(treeRows.length * STEP - GAP) / 16}rem` }}>
                        {[...indices].sort((a, b) => a - b).map((i) => {
                            const { node, depth, hasChildren } = treeRows[i];
                            const Icon = NODE_TYPE_ICON[node.type] || FileText;
                            const hasImage = isCanvasImageNodeType(node.type) && node.metadata?.content;
                            const active = selectedNodeIds.has(node.id);
                            return (
                                <div key={node.id} onFocus={() => setFocusId(node.id)} onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setFocusId(undefined); }}
                                    className={cn("absolute right-0 flex items-center rounded-lg transition", depth ? "left-5" : "left-0", !active && "hover:bg-black/5 dark:hover:bg-white/5")}
                                    style={{ top: `${(i * STEP) / 16}rem`, background: active ? theme.toolbar.activeBg : undefined }}>
                                    {depth ? <span className="pointer-events-none absolute -left-3 top-[calc(-50%-0.4rem)] h-[calc(100%+0.4rem)] w-3 rounded-bl-md border-b border-l opacity-45" style={{ borderColor: theme.node.stroke }} /> : null}
                                    {node.type === CanvasNodeType.Group && hasChildren ? (
                                        <button type="button" onClick={() => setCollapsedGroups((current) => (current.has(node.id) ? new Set([...current].filter((id) => id !== node.id)) : new Set(current).add(node.id)))} className="ml-1 grid size-6 shrink-0 place-items-center opacity-55 transition hover:opacity-100" aria-label={node.title}>
                                            <ChevronRight className={cn("size-3.5 transition-transform", !collapsedGroups.has(node.id) && "rotate-90")} />
                                        </button>
                                    ) : null}
                                    <button
                                        ref={i === selected ? selectedRef : undefined}
                                        type="button"
                                        onClick={() => onFocusNode(node.id)}
                                        className={cn("flex min-w-0 flex-1 items-center gap-3 py-2 pr-2 text-left", node.type === CanvasNodeType.Group && hasChildren ? "pl-0" : "pl-2")}
                                    >
                                        {hasImage ? (
                                            <NodeThumbnail node={node} projectId={projectId} pool={pool} visible={i >= first && i < end} />
                                        ) : (
                                            <span className="grid size-10 shrink-0 place-items-center overflow-hidden rounded-md">
                                                <Icon className="size-5 opacity-60" />
                                            </span>
                                        )}
                                        <span className="min-w-0 flex-1 space-y-0.5">
                                            <span className="block truncate text-sm font-medium leading-snug">{node.title || NODE_TYPE_LABEL[node.type] || "未命名节点"}</span>
                                            <span className="block truncate text-xs leading-snug opacity-50">{node.type === CanvasNodeType.Text ? node.metadata?.content || node.metadata?.prompt || "" : NODE_TYPE_LABEL[node.type] || node.type}</span>
                                        </span>
                                        {node.metadata?.status && node.metadata.status !== "idle" ? <span className="size-1.5 shrink-0 rounded-full" style={{ background: STATUS_COLOR[node.metadata.status] || "transparent" }} /> : null}
                                    </button>
                                </div>
                            );
                        })}
                    </div>
                ) : (
                    <div className="pt-16 text-center text-sm opacity-40">{nodes.length ? "无匹配节点" : "画布暂无节点"}</div>
                )}
            </div>
        </div>
    );
}, (p, n) => p.selectedNodeIds === n.selectedNodeIds && p.onFocusNode === n.onFocusNode && p.theme === n.theme &&
    (p.nodes === n.nodes || (p.nodes.length === n.nodes.length && p.nodes.every((a, i) => {
        const b = n.nodes[i];
        return a === b || (a.id === b.id && a.type === b.type && a.title === b.title && a.metadata === b.metadata);
    }))));

const CanvasAssetsTab = memo(function CanvasAssetsTab({ theme, onAssetDragStart, onAssetDragEnd }: { theme: CanvasTheme; onAssetDragStart: (payload: InsertAssetPayload) => void; onAssetDragEnd: () => void }) {
    const [source, setSource] = useState<"mine" | "library">("mine");
    const [formOpen, setFormOpen] = useState(false);

    return (
        <div className="flex h-full flex-col">
            <div className="flex items-center gap-4 px-3 pb-2 pt-1">
                <AssetSourceTab label="我的素材" active={source === "mine"} theme={theme} onClick={() => setSource("mine")} />
                <AssetSourceTab label="素材库" active={source === "library"} theme={theme} onClick={() => setSource("library")} />
            </div>
            {source === "mine" ? (
                <MyAssetsTab theme={theme} onAdd={() => setFormOpen(true)} onAssetDragStart={onAssetDragStart} onAssetDragEnd={onAssetDragEnd} />
            ) : (
                <LibraryAssetsTab theme={theme} onAssetDragStart={onAssetDragStart} onAssetDragEnd={onAssetDragEnd} />
            )}
            <AssetFormModal open={formOpen} onClose={() => setFormOpen(false)} />
        </div>
    );
});

function AssetSourceTab({ label, active, theme, onClick }: { label: string; active: boolean; theme: CanvasTheme; onClick: () => void }) {
    return (
        <button type="button" onClick={onClick} className="relative pb-1 text-xs font-semibold transition-opacity" style={{ color: theme.node.text, opacity: active ? 1 : 0.45 }}>
            {label}
            {active ? <span className="absolute inset-x-0 -bottom-px h-0.5 rounded-full" style={{ background: theme.toolbar.activeText }} /> : null}
        </button>
    );
}

function MyAssetsTab({ theme, onAdd, onAssetDragStart, onAssetDragEnd }: { theme: CanvasTheme; onAdd: () => void; onAssetDragStart: (payload: InsertAssetPayload) => void; onAssetDragEnd: () => void }) {
    const assets = useAssetStore((state) => state.assets);
    const [keyword, setKeyword] = useState("");
    const [type, setType] = useState("");
    const [category, setCategory] = useState("");
    const [selectedTags, setSelectedTags] = useState<string[]>([]);
    const [page, setPage] = useState(1);
    const categories = useMemo(() => Array.from(new Set(assets.flatMap((asset) => asset.category ? [asset.category] : []))), [assets]);
    const tags = useMemo(() => Array.from(new Set(assets.flatMap((asset) => asset.tags || []))), [assets]);
    const filtered = useMemo(() => {
        const query = keyword.trim().toLowerCase();
        return assets.filter((asset) => (!type || asset.kind === type) && (!category || asset.category === category) && (!selectedTags.length || selectedTags.some((tag) => asset.tags.includes(tag))) && (!query || [asset.title, asset.category || "", ...(asset.tags || [])].join(" ").toLowerCase().includes(query)));
    }, [assets, keyword, type, category, selectedTags]);
    const items = filtered.slice((page - 1) * ASSET_PAGE_SIZE, page * ASSET_PAGE_SIZE);

    useEffect(() => setPage((value) => Math.min(value, Math.max(1, Math.ceil(filtered.length / ASSET_PAGE_SIZE)))), [filtered.length]);
    useEffect(() => setPage(1), [keyword, type, category, selectedTags]);

    return (
        <>
            <div className="flex items-center gap-4 px-3 pb-2">
                {ASSET_TYPE_OPTIONS.map((option) => <AssetSourceTab key={option.value || "all"} label={option.label} active={type === option.value} theme={theme} onClick={() => setType(option.value)} />)}
            </div>
            <div className="grid grid-cols-2 gap-2 px-3 pb-2">
                <div className="min-w-0">
                    <div className="mb-1 text-xs opacity-50" style={{ color: theme.node.text }}>分类</div>
                    <Select size="small" className="w-full" value={category} onChange={setCategory} options={[{ label: "全部", value: "" }, ...categories.map((item) => ({ label: item, value: item }))]} />
                </div>
                <div className="min-w-0">
                    <div className="mb-1 text-xs opacity-50" style={{ color: theme.node.text }}>标签</div>
                    <Select mode="multiple" size="small" className="w-full" value={selectedTags} placeholder="全部" allowClear maxTagCount={1} onChange={(values) => setSelectedTags(values.includes("") ? [] : values)} options={[{ label: "全部", value: "" }, ...tags.map((tag) => ({ label: tag, value: tag }))]} />
                </div>
            </div>
            <div className="flex items-center gap-2 px-3 pb-2">
                <Input size="small" allowClear prefix={<Search className="size-3.5 text-stone-400" />} placeholder="搜索素材" value={keyword} onChange={(event) => setKeyword(event.target.value)} />
                <button type="button" onClick={onAdd} className="flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs font-semibold transition hover:bg-black/5 dark:hover:bg-white/10" style={{ color: theme.node.text }}>
                    <Plus className="size-3.5" />
                    添加
                </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
                {filtered.length ? <div className="grid grid-cols-2 gap-2 px-1 pt-1">{items.map((asset) => <AssetDragCard key={asset.id} asset={asset} theme={theme} onAssetDragStart={onAssetDragStart} onAssetDragEnd={onAssetDragEnd} />)}</div> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无素材" className="pt-16" />}
                {filtered.length > ASSET_PAGE_SIZE ? <Pagination className="!mt-3 flex justify-center" size="small" current={page} pageSize={ASSET_PAGE_SIZE} total={filtered.length} showSizeChanger={false} onChange={setPage} /> : null}
            </div>
        </>
    );
}

function LibraryAssetsTab({ theme, onAssetDragStart, onAssetDragEnd }: { theme: CanvasTheme; onAssetDragStart: (payload: InsertAssetPayload) => void; onAssetDragEnd: () => void }) {
    const [keyword, setKeyword] = useState("");
    const [type, setType] = useState("");
    const [category, setCategory] = useState("");
    const [selectedTags, setSelectedTags] = useState<string[]>([]);
    const [page, setPage] = useState(1);
    const query = useQuery({
        queryKey: ["canvas-side-library-assets", keyword, type, category, selectedTags, page],
        queryFn: () => fetchAssetLibrary({ keyword, type, category, tag: selectedTags, page, pageSize: ASSET_PAGE_SIZE }),
        retry: false,
    });
    const items = query.data?.items || [];
    const categories = query.data?.categories || [];
    const tags = query.data?.tags || [];

    useEffect(() => setPage(1), [keyword, type, category, selectedTags]);

    return (
        <>
            <div className="grid grid-cols-2 gap-2 px-3 pb-2">
                <div className="min-w-0">
                    <div className="mb-1 text-xs opacity-50" style={{ color: theme.node.text }}>分类</div>
                    <Select size="small" className="w-full" value={category} onChange={setCategory} options={[{ label: "全部", value: "" }, ...categories.map((item) => ({ label: item, value: item }))]} />
                </div>
                <div className="min-w-0">
                    <div className="mb-1 text-xs opacity-50" style={{ color: theme.node.text }}>标签</div>
                    <Select mode="multiple" size="small" className="w-full" value={selectedTags} placeholder="全部" allowClear maxTagCount={1} onChange={(values) => setSelectedTags(values.includes("") ? [] : values)} options={[{ label: "全部", value: "" }, ...tags.map((tag) => ({ label: tag, value: tag }))]} />
                </div>
            </div>
            <div className="flex items-center gap-2 px-3 pb-2">
                <Input size="small" allowClear prefix={<Search className="size-3.5 text-stone-400" />} placeholder="搜索素材" value={keyword} onChange={(event) => setKeyword(event.target.value)} />
                <Select size="small" variant="borderless" className="w-16" value={type} onChange={setType} options={ASSET_TYPE_OPTIONS} />
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
                {query.isLoading ? <div className="flex justify-center pt-16"><Spin size="small" /></div> : items.length ? <div className="grid grid-cols-2 gap-2 px-1 pt-1">{items.map((asset) => <LibraryAssetDragCard key={asset.id} asset={asset} theme={theme} onAssetDragStart={onAssetDragStart} onAssetDragEnd={onAssetDragEnd} />)}</div> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无素材" className="pt-16" />}
                {query.data?.total && query.data.total > ASSET_PAGE_SIZE ? <Pagination className="!mt-3 flex justify-center" size="small" current={page} pageSize={ASSET_PAGE_SIZE} total={query.data.total} showSizeChanger={false} onChange={setPage} /> : null}
            </div>
        </>
    );
}

function AssetDragCard({ asset, theme, onAssetDragStart, onAssetDragEnd }: { asset: Asset; theme: CanvasTheme; onAssetDragStart: (payload: InsertAssetPayload) => void; onAssetDragEnd: () => void }) {
    return <DraggableAssetCard theme={theme} title={asset.title} payload={assetPayload(asset)} kind={asset.kind} imageUrl={asset.kind === "text" ? asset.coverUrl : asset.kind === "image" ? asset.coverUrl || asset.data.dataUrl : asset.kind === "video" ? asset.coverUrl || asset.data.url : ""} text={asset.kind === "text" ? asset.data.content : ""} onAssetDragStart={onAssetDragStart} onAssetDragEnd={onAssetDragEnd} />;
}

function LibraryAssetDragCard({ asset, theme, onAssetDragStart, onAssetDragEnd }: { asset: AssetLibraryItem; theme: CanvasTheme; onAssetDragStart: (payload: InsertAssetPayload) => void; onAssetDragEnd: () => void }) {
    return <DraggableAssetCard theme={theme} title={asset.title} payload={libraryPayload(asset)} kind={asset.type} imageUrl={asset.coverUrl || asset.url} text={asset.content || asset.description} onAssetDragStart={onAssetDragStart} onAssetDragEnd={onAssetDragEnd} />;
}

function DraggableAssetCard({ theme, title, payload, kind, imageUrl, text, onAssetDragStart, onAssetDragEnd }: { theme: CanvasTheme; title: string; payload: InsertAssetPayload; kind: "text" | "image" | "video" | "audio"; imageUrl: string; text: string; onAssetDragStart: (payload: InsertAssetPayload) => void; onAssetDragEnd: () => void }) {
    return (
        <div
            draggable
            title={title}
            onDragStart={(event) => {
                event.dataTransfer.setData(CANVAS_ASSET_DRAG_TYPE, "asset");
                event.dataTransfer.effectAllowed = "copy";
                onAssetDragStart(payload);
            }}
            onDragEnd={onAssetDragEnd}
            className="group relative aspect-square cursor-grab overflow-hidden rounded-xl border transition duration-200 hover:-translate-y-0.5 hover:shadow-lg active:cursor-grabbing"
            style={{ borderColor: theme.node.stroke, background: theme.node.panel }}
        >
            {kind === "text" ? imageUrl ? <div className="flex size-full flex-col"><img src={imageUrl} alt={title} className="h-1/2 w-full object-cover" /><div className="h-1/2 overflow-hidden whitespace-pre-wrap break-words p-2.5 text-[11px] leading-snug opacity-80">{text}</div></div> : <div className="size-full overflow-hidden whitespace-pre-wrap break-words p-2.5 text-[11px] leading-snug opacity-80">{text}</div> : kind === "audio" ? <span className="grid size-full place-items-center"><Music2 className="size-8 opacity-45" /></span> : imageUrl ? kind === "video" ? <video src={imageUrl + "#t=0.1"} muted playsInline preload="metadata" className="size-full object-cover transition duration-300 group-hover:scale-[1.04]" /> : <img src={imageUrl} alt={title} className="size-full object-cover transition duration-300 group-hover:scale-[1.04]" /> : <span className="grid size-full place-items-center"><FileText className="size-8 opacity-45" /></span>}
        </div>
    );
}

function assetPayload(asset: Asset): InsertAssetPayload {
    if (asset.kind === "text") return { kind: "text", content: asset.data.content, title: asset.title, assetId: asset.id, source: "asset" };
    if (asset.kind === "image") return { kind: "image", dataUrl: asset.data.dataUrl, storageKey: asset.data.storageKey, title: asset.title, assetId: asset.id, width: asset.data.width, height: asset.data.height, bytes: asset.data.bytes, mimeType: asset.data.mimeType, source: "asset" };
    if (asset.kind === "video") return { kind: "video", url: asset.data.url, storageKey: asset.data.storageKey, title: asset.title, assetId: asset.id, width: asset.data.width, height: asset.data.height, bytes: asset.data.bytes, mimeType: asset.data.mimeType, source: "asset" };
    return { kind: "audio", url: asset.data.url, storageKey: asset.data.storageKey, title: asset.title, assetId: asset.id, bytes: asset.data.bytes, mimeType: asset.data.mimeType, durationMs: asset.data.durationMs, source: "asset" };
}

function libraryPayload(asset: AssetLibraryItem): InsertAssetPayload {
    if (asset.type === "text") return { kind: "text", content: asset.content, title: asset.title, assetId: asset.id, source: "library" };
    if (asset.type === "image") return { kind: "image", dataUrl: asset.url, title: asset.title, assetId: asset.id, source: "library" };
    if (asset.type === "video") return { kind: "video", url: asset.url, title: asset.title, assetId: asset.id, source: "library" };
    return { kind: "audio", url: asset.url, title: asset.title, assetId: asset.id, source: "library" };
}

const CanvasPromptsTab = memo(function CanvasPromptsTab({ theme, onInsert }: { theme: CanvasTheme; onInsert: (payload: InsertAssetPayload) => void }) {
    const copyText = useCopyText();
    const isLoggedIn = useUserStore((s) => Boolean(s.token && s.user));
    const isUserReady = useUserStore((s) => s.isReady);
    const hasHydrated = useLocalPromptSourceStore((s) => s.hasHydrated);
    const hiddenBuiltIn = useLocalPromptSourceStore((s) => s.hiddenBuiltIn);
    const customSources = useLocalPromptSourceStore((s) => s.customSources);
    const cachedItems = useLocalPromptSourceStore((s) => s.cachedItems);
    const ready = isUserReady && (isLoggedIn || hasHydrated);
    const exclude = isLoggedIn ? EMPTY_STRINGS : hiddenBuiltIn;
    const localSources = useMemo(() => (isLoggedIn ? [] : customSources.filter((s) => s.enabled)), [customSources, isLoggedIn]);
    const [keyword, setKeyword] = useState("");
    const [searchKeyword, setSearchKeyword] = useState("");
    const [expanded, setExpanded] = useState<Record<string, boolean>>({ system: true });
    const [detail, setDetail] = useState<Prompt | null>(null);
    const listRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        const trimmed = keyword.trim();
        const timer = window.setTimeout(() => {
            setSearchKeyword((prev) => {
                if (prev !== trimmed) listRef.current?.scrollTo({ top: 0 });
                return trimmed;
            });
        }, trimmed ? 250 : 0);
        return () => window.clearTimeout(timer);
    }, [keyword]);

    const categoryQuery = useQuery({
        queryKey: ["canvas-side-prompt-categories"],
        queryFn: fetchPromptCategories,
        enabled: ready,
        retry: 1,
    });
    const remoteCategories = useMemo(() => {
        const list = (categoryQuery.data || []).map((item) => item.category).filter((category) => category && !exclude.includes(category));
        return list.includes("system") ? ["system", ...list.filter((c) => c !== "system")] : list;
    }, [categoryQuery.data, exclude]);

    return (
        <div className="flex h-full flex-col">
            <div className="px-3 pb-2.5 pt-1">
                <Input size="small" allowClear prefix={<Search className="size-3.5 text-stone-400" />} placeholder="搜索提示词" value={keyword} onChange={(event) => setKeyword(event.target.value)} />
            </div>
            <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
                {!ready || categoryQuery.isLoading ? <div className="flex justify-center pt-16"><Spin size="small" /></div> : (
                    searchKeyword ? (
                        <PromptSearchResults key={searchKeyword} keyword={searchKeyword} exclude={exclude} remoteCategories={remoteCategories} localSources={localSources} cachedItems={cachedItems} theme={theme} scrollRootRef={listRef} onView={setDetail} onInsert={onInsert} />
                    ) : (
                        <div className="space-y-2">
                            {remoteCategories.map((category) => (
                                <PromptGroup key={category} category={category} open={Boolean(expanded[category])} theme={theme} scrollRootRef={listRef} onToggle={() => setExpanded((current) => ({ ...current, [category]: !current[category] }))} onView={setDetail} onInsert={onInsert} />
                            ))}
                            {localSources.map((source) => {
                                const key = `local:${source.id}`;
                                return <PromptGroup key={key} category={source.name} localItems={cachedItems[source.id] || EMPTY_PROMPTS} open={Boolean(expanded[key])} theme={theme} scrollRootRef={listRef} onToggle={() => setExpanded((current) => ({ ...current, [key]: !current[key] }))} onView={setDetail} onInsert={onInsert} />;
                            })}
                        </div>
                    )
                )}
            </div>
            <PromptDetailDialog prompt={detail} onClose={() => setDetail(null)} onCopy={(prompt) => copyText(prompt, "已复制提示词")} />
        </div>
    );
});

const nextPromptPage = (last: { items: Prompt[]; total: number }, pages: { items: Prompt[] }[]) =>
    last.items.length > 0 && pages.reduce((sum, page) => sum + page.items.length, 0) < last.total ? pages.length + 1 : undefined;

function useScrollLoadMore(targetRef: RefObject<HTMLDivElement | null>, rootRef: RefObject<HTMLDivElement | null>, enabled: boolean, triggerKey: number, onLoadMore: () => void | Promise<unknown>) {
    const pendingRef = useRef(false);
    const fnRef = useRef(onLoadMore);
    useEffect(() => { fnRef.current = onLoadMore; }, [onLoadMore]);
    useEffect(() => {
        const target = targetRef.current;
        if (!enabled || !target) return;
        const observer = new IntersectionObserver(
            ([entry]) => {
                if (!entry?.isIntersecting || pendingRef.current) return;
                pendingRef.current = true;
                void Promise.resolve().then(() => fnRef.current()).catch(() => {}).finally(() => { pendingRef.current = false; });
            },
            { root: rootRef.current, rootMargin: "200px" },
        );
        observer.observe(target);
        return () => observer.disconnect();
    }, [enabled, rootRef, targetRef, triggerKey]);
}

function PromptSearchResults({ keyword, exclude, remoteCategories, localSources, cachedItems, theme, scrollRootRef, onView, onInsert }: { keyword: string; exclude: string[]; remoteCategories: string[]; localSources: LocalPromptSource[]; cachedItems: Record<string, Prompt[]>; theme: CanvasTheme; scrollRootRef: RefObject<HTMLDivElement | null>; onView: (prompt: Prompt) => void; onInsert: (payload: InsertAssetPayload) => void }) {
    const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
    const loadMoreRef = useRef<HTMLDivElement>(null);
    const query = useInfiniteQuery({
        queryKey: ["canvas-side-prompt-search", keyword, exclude],
        initialPageParam: 1,
        queryFn: ({ pageParam }) => fetchPrompts({ keyword, exclude, page: pageParam, pageSize: PROMPT_BATCH_SIZE, skipTags: true }),
        getNextPageParam: nextPromptPage,
        enabled: remoteCategories.length > 0,
        staleTime: PROMPT_CACHE_TIME,
        gcTime: PROMPT_CACHE_TIME,
        retry: 1,
    });
    const remoteItems = useMemo(() => query.data?.pages?.flatMap((page) => page.items) || EMPTY_PROMPTS, [query.data]);
    const groups = useMemo(() => {
        const map = new Map<string, Prompt[]>();
        remoteItems.forEach((item) => {
            const list = map.get(item.category);
            if (list) list.push(item);
            else map.set(item.category, [item]);
        });
        const order = [...remoteCategories, ...Array.from(map.keys()).filter((c) => !remoteCategories.includes(c))];
        const kw = keyword.toLowerCase();
        return [
            ...order.flatMap((category) => (map.has(category) ? [{ key: category, category, items: map.get(category)!, local: false }] : [])),
            ...localSources.flatMap((source) => {
                const matched = (cachedItems[source.id] || EMPTY_PROMPTS).filter((item) => [item.title, item.prompt].join(" ").toLowerCase().includes(kw));
                return matched.length ? [{ key: `local:${source.id}`, category: source.name, items: matched, local: true }] : [];
            }),
        ];
    }, [cachedItems, keyword, localSources, remoteCategories, remoteItems]);
    const pending = remoteCategories.length > 0 && query.isLoading;
    const failed = remoteCategories.length > 0 && query.isError && !remoteItems.length;

    useScrollLoadMore(loadMoreRef, scrollRootRef, Boolean(query.hasNextPage), remoteItems.length, () => query.fetchNextPage());

    return (
        <div className="space-y-2">
            {pending ? <div className="flex justify-center py-6"><Spin size="small" /></div> : failed ? (
                <button type="button" onClick={() => void query.refetch()} className="block w-full py-4 text-center text-xs text-red-500 opacity-80 transition hover:opacity-100">加载失败，点击重试</button>
            ) : null}
            {groups.map(({ key, category, items, local }) => (
                <PromptGroup key={key} category={category} localItems={items} open={!collapsed[key]} theme={theme} scrollRootRef={scrollRootRef} onToggle={() => setCollapsed((c) => ({ ...c, [key]: !c[key] }))} onView={onView} onInsert={onInsert} noBatch={!local} />
            ))}
            {query.hasNextPage ? (
                <div ref={loadMoreRef} className="flex justify-center py-2">
                    {query.isFetchingNextPage ? <Spin size="small" /> : query.isFetchNextPageError ? <button type="button" onClick={() => void query.fetchNextPage()} className="text-xs text-red-500 opacity-80 transition hover:opacity-100">加载失败，点击重试</button> : null}
                </div>
            ) : null}
            {!pending && !failed && !groups.length ? <div className="py-8 text-center text-xs opacity-40">没有找到匹配的提示词</div> : null}
        </div>
    );
}

function PromptGroup({ category, localItems, open, theme, scrollRootRef, onToggle, onView, onInsert, noBatch }: { category: string; localItems?: Prompt[]; open: boolean; theme: CanvasTheme; scrollRootRef: RefObject<HTMLDivElement | null>; onToggle: () => void; onView: (prompt: Prompt) => void; onInsert: (payload: InsertAssetPayload) => void; noBatch?: boolean }) {
    const label = category === "system" ? "系统提示词" : category;
    const [localLimit, setLocalLimit] = useState(PROMPT_BATCH_SIZE);
    const loadMoreRef = useRef<HTMLDivElement>(null);
    const query = useInfiniteQuery({
        queryKey: ["canvas-side-prompt-category-pages", localItems ? "" : category],
        initialPageParam: 1,
        queryFn: ({ pageParam }) => fetchPrompts({ category, page: pageParam, pageSize: PROMPT_BATCH_SIZE, skipTags: true }),
        getNextPageParam: nextPromptPage,
        enabled: open && !localItems,
        staleTime: PROMPT_CACHE_TIME,
        gcTime: PROMPT_CACHE_TIME,
        retry: 1,
    });
    const items = useMemo(() => (localItems ? (noBatch ? localItems : localItems.slice(0, localLimit)) : query.data?.pages?.flatMap((page) => page.items) || EMPTY_PROMPTS), [localItems, localLimit, noBatch, query.data]);
    const total = localItems ? localItems.length : query.data?.pages?.[0]?.total ?? 0;
    const hasMore = localItems ? !noBatch && items.length < localItems.length : Boolean(query.hasNextPage);

    useEffect(() => setLocalLimit(PROMPT_BATCH_SIZE), [open]);
    useScrollLoadMore(loadMoreRef, scrollRootRef, open && hasMore, items.length, () => (localItems ? setLocalLimit((value) => value + PROMPT_BATCH_SIZE) : query.fetchNextPage()));

    return (
        <div>
            <button type="button" onClick={onToggle} className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1.5 text-left text-xs font-semibold opacity-75 transition hover:opacity-100">
                <ChevronRight className={cn("size-3.5 transition-transform", open && "rotate-90")} />
                <BookOpen className="size-3.5" />
                <span className="min-w-0 flex-1 truncate">{label}</span>
                {(localItems || (query.isSuccess && (category === "system" || open))) ? <span className="opacity-50">{total}</span> : null}
            </button>
            {open ? (
                <div className="space-y-1.5 px-1 pb-2 pt-1">
                    {!localItems && query.isLoading ? <div className="flex justify-center py-6"><Spin size="small" /></div> : !localItems && query.isError && !items.length ? (
                        <button type="button" onClick={() => void query.refetch()} className="block w-full py-4 text-center text-xs text-red-500 opacity-80 transition hover:opacity-100">
                            加载失败，点击重试
                        </button>
                    ) : items.length ? (
                        <>
                            {items.map((item) => <PromptRow key={item.id} item={item} theme={theme} onView={() => onView(item)} onInsert={onInsert} />)}
                            {hasMore ? (
                                <div ref={loadMoreRef} className="flex justify-center py-2">
                                    {!localItems && query.isFetchingNextPage ? <Spin size="small" /> : !localItems && query.isFetchNextPageError ? <button type="button" onClick={() => void query.fetchNextPage()} className="text-xs text-red-500 opacity-80 transition hover:opacity-100">加载失败，点击重试</button> : null}
                                </div>
                            ) : null}
                        </>
                    ) : (
                        <div className="py-4 text-center text-xs opacity-40">{category === "system" ? "暂无提示词" : "该分类暂无提示词"}</div>
                    )}
                </div>
            ) : null}
        </div>
    );
}

function PromptRow({ item, theme, onView, onInsert }: { item: Prompt; theme: CanvasTheme; onView: () => void; onInsert: (payload: InsertAssetPayload) => void }) {
    return (
        <div className="group relative flex items-center gap-2.5 rounded-lg px-2 py-2 transition hover:bg-black/5 dark:hover:bg-white/5 [content-visibility:auto] [contain-intrinsic-size:auto_64px]">
            <button type="button" onClick={onView} className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
                {item.coverUrl ? <img src={item.coverUrl} alt="" className="size-10 shrink-0 rounded-md object-cover" loading="lazy" /> : <span className="grid size-10 shrink-0 place-items-center rounded-md" style={{ background: theme.node.panel }}><FileText className="size-4 opacity-50" /></span>}
                <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium leading-snug">{item.title}</span>
                    <span className="mt-0.5 block truncate text-xs leading-snug opacity-50">{item.prompt}</span>
                </span>
            </button>
            <div className="flex shrink-0 flex-col items-center gap-0.5">
                {item.coverUrl ? <button type="button" onClick={() => onInsert({ kind: "image", dataUrl: item.coverUrl, title: item.title })} className="grid size-6 place-items-center rounded-md opacity-60 transition hover:bg-black/10 hover:opacity-100 dark:hover:bg-white/10" style={{ color: theme.toolbar.activeText }} title="插入图片" aria-label="插入图片"><ImagePlus className="size-3.5" /></button> : null}
                <button type="button" onClick={() => onInsert({ kind: "text", content: item.prompt, title: item.title })} className="grid size-6 place-items-center rounded-md opacity-60 transition hover:bg-black/10 hover:opacity-100 dark:hover:bg-white/10" style={{ color: theme.toolbar.activeText }} title="插入提示词" aria-label="插入提示词"><Plus className="size-3.5" /></button>
            </div>
        </div>
    );
}
