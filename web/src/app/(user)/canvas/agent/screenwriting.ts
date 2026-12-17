import type { CanvasAgentActionName } from "./canvas-agent-tools";

const reads = new Set<CanvasAgentActionName>([
    "present_choices", "get_canvas_summary", "get_selected_nodes", "query_canvas_nodes",
    "get_node", "get_upstream_nodes", "get_downstream_nodes", "get_connected_nodes",
    "get_generation_config", "get_generation_task", "read_skill_file", "get_media_task_status", "analyze_video",
]);

export function screenwritingRead(name: CanvasAgentActionName) {
    return reads.has(name);
}

// Create a new decision scope for every user message. A batch can request several videos concurrently.
export function videoPermission(mode: "each" | "turn" | "auto") {
    let shared: Promise<boolean> | undefined;
    return (ask: () => Promise<boolean>) => {
        if (mode === "auto") return Promise.resolve(true);
        if (mode === "turn") return shared ??= ask();
        return ask();
    };
}
