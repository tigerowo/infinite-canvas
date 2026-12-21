import type { CanvasProject } from "@/app/(user)/canvas/stores/use-canvas-store";
import { apiGet, apiPost } from "@/services/api/request";
import { useUserStore } from "@/stores/use-user-store";

export async function listCanvasProjects(token: string) {
    return apiGet<CanvasProject[]>("/api/v1/canvas/projects", undefined, token);
}

export async function watchCanvasHistory(token: string, session: string, signal: AbortSignal) {
    while (!signal.aborted && useUserStore.getState().token === token) {
        try {
            const r = await fetch("/api/v1/canvas/history?session=" + encodeURIComponent(session), {
                method: "POST", headers: { Authorization: "Bearer " + token, "X-Canvas-Node-Request": "true" }, signal,
            });
            if (r.status === 401 || r.status === 403) return;
        } catch { /* 连接中断后仅在编辑会话仍有效时重连 */ }
        if (signal.aborted || useUserStore.getState().token !== token) return;
        await new Promise(resolve => setTimeout(resolve, 2000));
    }
}

export async function saveCanvasProject(
    token: string,
    project: CanvasProject,
    history?: { session?: string; held?: string[]; keep?: string[]; removed?: string[] },
) {
    type Ack = Pick<CanvasProject, "updatedAt">;
    return apiPost<Ack | { project: Ack; watch: boolean }>(
        "/api/v1/canvas/projects",
        { data: project, ...history, ack: true },
        token,
    );
}

export async function syncCanvasProjects(
    token: string,
    projects: CanvasProject[],
) {
    return apiPost<CanvasProject[]>(
        "/api/v1/canvas/projects/sync",
        { projects },
        token,
    );
}

export async function stopCanvasTask(kind: "image" | "video" | "audio", id: string, workflow: boolean, source: "canvas" | "video-workbench" = "canvas") {
    const token = useUserStore.getState().token;
    if (!token) throw new Error("请先登录后再停止云端任务");
    return apiPost<{ stopped: boolean }>("/api/v1/canvas/tasks/stop", { kind, id, workflow, source }, token);
}

export async function deleteCanvasProjects(ids: string[], keep: string[] = [], session?: string, removed?: string[]) {
    const token = useUserStore.getState().token;
    const projectIds = Array.from(
        new Set(ids.map((id) => id.trim()).filter(Boolean)),
    );
    if (!token || !projectIds.length) return;
    return apiPost<{ deleted: boolean }>(
        "/api/v1/canvas/projects/delete",
        { ids: projectIds, keep, session, removed },
        token,
    );
}
