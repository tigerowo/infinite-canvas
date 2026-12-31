"use client";

import { Check, Copy, Download, Pencil, Trash2, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { App, Button, Input } from "antd";

import { useCanvasStore, type CanvasProjectEntry } from "../stores/use-canvas-store";
import { useCanvasUiStore } from "../stores/use-canvas-ui-store";
import { CanvasNodeType } from "../types";
import { exportCanvasProjects } from "../utils/canvas-export";

const modifiedTime = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });

export function CanvasProjectCard({ project }: { project: CanvasProjectEntry }) {
    const { message } = App.useApp();
    const router = useRouter();
    const { importProject, loadProject, renameProject } = useCanvasStore.getState();
    const selected = useCanvasUiStore(state => state.selectedProjectIds.includes(project.id));
    const editing = useCanvasUiStore(state => state.editingProjectId === project.id);
    const editingTitle = useCanvasUiStore(state => editing ? state.editingProjectTitle : "");
    const { startEditingProject, setEditingProjectTitle, stopEditingProject, toggleSelectedProjectId, setDeleteProjectIds } = useCanvasUiStore.getState();
    const updated = new Date(project.updatedAt);
    const open = () => router.push(`/canvas/${project.id}`);
    const saveTitle = async () => {
        try {
            await renameProject(project.id, editingTitle);
            if (useCanvasUiStore.getState().editingProjectId === project.id) stopEditingProject();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "画布重命名失败");
        }
    };
    const duplicate = async () => {
        const source = await loadProject(project.id).catch(() => null);
        if (!source) return void message.error("画布加载失败，未复制");
        const copy = structuredClone(source);
        for (const node of copy.nodes || []) {
            const meta = node.metadata;
            if (!meta) continue;
            delete meta.clientTaskId;
            delete meta.taskBackend;
            if (meta.status !== "loading" && meta.status !== "stopping") continue;
            meta.status = node.type !== CanvasNodeType.Text && meta.content ? "success" : "idle";
            delete meta.errorDetails;
            delete meta.startedAt;
            delete meta.progress;
            delete meta.imageTaskId;
            delete meta.audioTaskId;
            delete meta.videoTaskId;
            delete meta.videoTaskVideoId;
        }
        for (const session of copy.chatSessions || []) {
            if (session.agentState) session.agentState.pendingTaskIds = [];
            for (const item of session.messages || []) {
                if (item.status !== "thinking" && item.status !== "running") continue;
                item.status = "waiting";
                delete item.activity;
            }
        }
        copy.createdAt = "";
        copy.title = `${source.title?.trim() || "未命名画布"} - 副本`;
        importProject(copy);
        message.success("已复制画布");
    };

    return (
        <article className="group flex min-h-44 cursor-pointer flex-col justify-between rounded-2xl bg-[#f1eee8] p-5 transition hover:bg-[#ebe6dc] dark:bg-white/5 dark:hover:bg-white/10" onClick={() => !editing && open()}>
            <div className="flex items-start gap-3">
                <input
                    type="checkbox"
                    checked={selected}
                    onClick={(event) => event.stopPropagation()}
                    onChange={(event) => toggleSelectedProjectId(project.id, event.target.checked)}
                    className="mt-1 size-4 accent-stone-950 dark:accent-stone-100"
                    aria-label={`选择 ${project.title}`}
                />
                {editing ? (
                    <Input className="min-w-0" value={editingTitle} onClick={(event) => event.stopPropagation()} onChange={(event) => setEditingProjectTitle(event.target.value)} onKeyDown={(event) => event.key === "Enter" && saveTitle()} autoFocus />
                ) : (
                    <button
                        type="button"
                        className="min-w-0 cursor-pointer text-left"
                        onClick={(event) => {
                            event.stopPropagation();
                            open();
                        }}
                    >
                        <h2 className="truncate text-xl font-semibold">{project.title}</h2>
                        <p className="mt-3 text-sm leading-6 text-stone-600 dark:text-stone-400">
                            {"nodes" in project ? project.nodes.length : project.nodeCount} 个节点 · {"connections" in project ? project.connections.length : project.connectionCount} 条连线
                        </p>
                    </button>
                )}
            </div>
            <div className="mt-8 flex items-end justify-between gap-3">
                <p className="text-xs text-stone-500">更新于 {Number.isNaN(updated.getTime()) ? updated.toString() : modifiedTime.format(updated)}</p>
                <div className="flex items-center gap-1" onClick={(event) => event.stopPropagation()}>
                    {editing ? (
                        <>
                            <Button type="text" size="small" shape="circle" icon={<Check className="size-4" />} onClick={saveTitle} aria-label="保存名称" />
                            <Button type="text" size="small" shape="circle" icon={<X className="size-4" />} onClick={stopEditingProject} aria-label="取消重命名" />
                        </>
                    ) : (
                        <>
                            <Button type="text" size="small" shape="circle" icon={<Copy className="size-4" />} onClick={duplicate} aria-label="复制画布" title="复制画布" />
                            <Button type="text" size="small" shape="circle" icon={<Download className="size-4" />} onClick={() => void exportCanvasProjects([project], project.title || "无限画布").catch(() => message.error("画布导出失败"))} aria-label="导出" />
                            <Button type="text" size="small" shape="circle" icon={<Pencil className="size-4" />} onClick={() => startEditingProject(project.id, project.title)} aria-label="重命名" />
                            <Button type="text" size="small" shape="circle" icon={<Trash2 className="size-4" />} onClick={() => setDeleteProjectIds([project.id])} aria-label="删除" />
                        </>
                    )}
                </div>
            </div>
        </article>
    );
}
