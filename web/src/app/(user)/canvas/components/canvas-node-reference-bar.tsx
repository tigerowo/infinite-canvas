"use client";

import { useState, useSyncExternalStore, type HTMLAttributes } from "react";
import { useParams } from "next/navigation";
import { FileText, Image as ImageIcon, Music2, Plus, Video, X } from "lucide-react";
import { Popover } from "antd";

import { canvasThemes } from "@/lib/canvas-theme";
import { getImagePreviewRevision, previewUrlFor, subscribeImagePreviews } from "@/services/image-storage";
import { useThemeStore } from "@/stores/use-theme-store";
import { buildAllCanvasResourceReferences, type CanvasResourceReference } from "../utils/canvas-resource-references";
import type { CanvasNodeData } from "../types";

export function CanvasNodeReferenceBar({ nodeId, connectedNodes, onDisconnect, onStartSelection, movableIds, onMove }: { nodeId: string; connectedNodes: CanvasNodeData[]; onDisconnect?: (fromNodeId: string, toNodeId: string) => void; onStartSelection?: (nodeId: string) => void; movableIds?: ReadonlySet<string>; onMove?: (nodeId: string, movedId: string, targetId: string) => void }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const references = buildAllCanvasResourceReferences(connectedNodes);
    const [drag, setDrag] = useState<{ sourceId: string; targetId?: string } | null>(null);
    const dragType = `application/x-canvas-reference-${nodeId.toLowerCase()}`;
    useSyncExternalStore(subscribeImagePreviews, getImagePreviewRevision, getImagePreviewRevision);
    return (
        <div className="mb-2">
            <div className="mb-1.5 text-[11px] font-medium" style={{ color: theme.node.muted }}>参考内容</div>
            <div className="thin-scrollbar flex min-h-12 gap-2 overflow-x-auto pb-1">
                {references.map((reference) => {
                    const dragProps: HTMLAttributes<HTMLDivElement> | undefined = onMove && movableIds?.has(reference.nodeId) ? {
                        draggable: true,
                        className: drag?.sourceId === reference.nodeId ? "opacity-50" : drag?.targetId === reference.nodeId ? "outline-2 -outline-offset-2" : undefined,
                        onDragStart(event) {
                            event.dataTransfer.setData(dragType, reference.nodeId);
                            event.dataTransfer.effectAllowed = "move";
                            setDrag({ sourceId: reference.nodeId });
                        },
                        onDragOver(event) {
                            if (!event.dataTransfer.types.includes(dragType)) return;
                            event.preventDefault();
                            if (drag && drag.targetId !== reference.nodeId) setDrag({ ...drag, targetId: reference.nodeId });
                        },
                        onDragLeave(event) {
                            if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
                            setDrag((current) => current?.targetId === reference.nodeId ? { ...current, targetId: undefined } : current);
                        },
                        onDragEnd() {
                            setDrag(null);
                        },
                        onDrop(event) {
                            const movedId = event.dataTransfer.getData(dragType);
                            if (!movedId) return;
                            event.preventDefault();
                            event.stopPropagation();
                            setDrag(null);
                            if (movedId === reference.nodeId) return;
                            const editor = document.activeElement;
                            if (editor instanceof HTMLElement && editor.isContentEditable && event.currentTarget.closest("[data-canvas-no-zoom]")?.contains(editor)) editor.blur();
                            onMove(nodeId, movedId, reference.nodeId);
                        },
                    } : undefined;
                    return <ReferenceItem key={reference.id} reference={reference} onRemove={() => onDisconnect?.(reference.nodeId, nodeId)} dragProps={dragProps} />;
                })}
                <button type="button" className="grid size-12 shrink-0 place-items-center rounded-xl border bg-transparent transition hover:opacity-70" style={{ borderColor: theme.toolbar.border, color: theme.node.muted }} title="从画布选择参考节点" onClick={() => onStartSelection?.(nodeId)}>
                    <Plus className="size-4" />
                </button>
            </div>
        </div>
    );
}

function ReferenceItem({ reference, onRemove, dragProps }: { reference: CanvasResourceReference; onRemove: () => void; dragProps?: HTMLAttributes<HTMLDivElement> }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const projectId = useParams<{ id: string }>().id;
    const Icon = reference.kind === "image" ? ImageIcon : reference.kind === "video" ? Video : reference.kind === "audio" ? Music2 : FileText;
    const isMedia = reference.kind === "image" || reference.kind === "video";
    const previewUrl = reference.kind === "image" ? previewUrlFor(`canvas-node:${projectId}:${reference.nodeId}`, reference.previewSource) || reference.previewUrl : reference.previewUrl;
    return (
        <Popover placement="topLeft" mouseEnterDelay={0.15} content={<ReferencePreview reference={reference} previewUrl={previewUrl} />} arrow={!isMedia} destroyOnHidden={reference.kind === "video"} styles={isMedia ? { container: { padding: 0, background: "transparent", boxShadow: "none" } } : undefined}>
            <div {...dragProps} className={`group relative grid size-12 shrink-0 place-items-center rounded-xl border [&[draggable=true]]:cursor-grab [&[draggable=true]:active]:opacity-50 ${dragProps?.className ?? ""}`} style={{ background: theme.toolbar.activeBg, borderColor: theme.toolbar.border, outlineColor: theme.node.text }}>
                <span className="grid size-full place-items-center overflow-hidden rounded-[inherit]">
                    {reference.kind === "image" && previewUrl ? <img src={previewUrl} alt="" draggable={dragProps ? false : undefined} className="size-full object-cover" /> : reference.kind === "video" && previewUrl ? <video src={previewUrl} className="size-full object-cover" muted /> : <Icon className="size-4 opacity-65" />}
                </span>
                <button type="button" className="absolute right-0 top-0 grid size-5 place-items-center rounded-full border opacity-0 shadow-sm transition-opacity group-hover:opacity-100 focus-visible:opacity-100" style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border }} aria-label="断开参考连接" title="断开参考连接" onMouseDown={(event) => event.stopPropagation()} onClick={(event) => { event.stopPropagation(); onRemove(); }}><X className="size-3" /></button>
            </div>
        </Popover>
    );
}

function ReferencePreview({ reference, previewUrl }: { reference: CanvasResourceReference; previewUrl?: string }) {
    if (reference.kind === "image" && previewUrl) return <img src={previewUrl} alt={reference.title} className="block max-h-52 max-w-72 rounded-lg object-contain" />;
    if (reference.kind === "video" && previewUrl) return <video src={previewUrl} className="block max-h-52 max-w-72 rounded-lg" autoPlay muted playsInline preload="metadata" />;
    if (reference.kind === "audio" && previewUrl) return <audio src={previewUrl} className="w-72" controls />;
    return <div className="max-h-52 w-72 overflow-auto whitespace-pre-wrap text-sm">{reference.text || reference.title || "暂无内容"}</div>;
}
