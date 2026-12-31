import type { CanvasProject, CanvasProjectSummary } from "@/app/(user)/canvas/stores/use-canvas-store";
import { apiGet, apiPost } from "@/services/api/request";
import { useUserStore } from "@/stores/use-user-store";

const projectsPath = "/api/v1/canvas/projects";

export function listCanvasProjects(token: string) {
    return apiGet<CanvasProjectSummary[]>(projectsPath, undefined, token);
}

export function getCanvasProject(token: string, id: string, cachedAt?: string) {
    return apiGet<CanvasProject | null>(`${projectsPath}/${encodeURIComponent(id)}`, cachedAt ? { cachedAt } : undefined, token);
}

export function renameCanvasProject(token: string, id: string, title: string, updatedAt: string) {
    return apiPost<{ previous: string; updatedAt: string; nodeCount: number; connectionCount: number }>(
        `${projectsPath}/${encodeURIComponent(id)}/rename`, { title, updatedAt }, token);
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

export function saveCanvasProject(
    token: string,
    project: CanvasProject,
    history?: { session?: string; held?: string[]; keep?: string[]; removed?: string[] },
) {
    type Ack = Pick<CanvasProject, "updatedAt">;
    return apiPost<Ack | { project: Ack; watch: boolean }>(projectsPath, { data: project, ...history, ack: true }, token);
}

export function syncCanvasProjects(token: string, projects: CanvasProject[]) {
    return apiPost<CanvasProjectSummary[]>(`${projectsPath}/sync`, { projects }, token);
}

export async function stopCanvasTask(kind: "image" | "video" | "audio", id: string, workflow: boolean, source: "canvas" | "video-workbench" = "canvas") {
    const token = useUserStore.getState().token;
    if (!token) throw new Error("请先登录后再停止云端任务");
    return apiPost<{ stopped: boolean }>("/api/v1/canvas/tasks/stop", { kind, id, workflow, source }, token);
}

export async function deleteCanvasProjects(ids: string[], keep: string[] = [], session?: string, removed?: string[]) {
    const token = useUserStore.getState().token;
    const projectIds = [...new Set(ids.map(id => id.trim()).filter(Boolean))];
    if (!token || !projectIds.length) return;
    return apiPost<{ deleted: boolean }>(`${projectsPath}/delete`, { ids: projectIds, keep, session, removed }, token);
}
