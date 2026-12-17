import { SCREENWRITING_SKILL } from "./skills/screenwriting";
import { screenwritingRead } from "./screenwriting";
import {
    CANVAS_AGENT_JSON_FALLBACK_SIGNAL,
    canvasAgentSystemPrompt,
    canvasAgentTokenCalibrationKey,
    isCanvasAgentContextLimitError,
    requestCanvasAgentCheckpoint,
    requestCanvasAgentTurn,
} from "@/services/api/canvas-agent";
import type { AiConfig } from "@/stores/use-config-store";
import type {
    CanvasAgentContent,
    CanvasAgentContextUsage,
    CanvasAgentJsonFallbackMode,
    CanvasAgentProtocolMessage,
    CanvasAgentState,
    CanvasAgentToolMode,
    CanvasAssistantMessageStatus,
    CanvasAssistantReference,
} from "../types";
import { serializeCanvasAgentContext, type CanvasAgentContext } from "./canvas-agent-context";
import { buildCanvasAgentSkillPrompt } from "./canvas-agent-skills";
import {
    compactCanvasAgentHistory,
    estimateCanvasAgentInputTokens,
    canvasAgentInputBudget,
    serializeCanvasAgentMessagesForCheckpoint,
} from "./canvas-agent-memory";
import {
    CANVAS_AGENT_SKILL_FILE_TOOL,
    CANVAS_AGENT_TOOLS,
    CANVAS_AGENT_VIDEO_TOOL,
    canvasAgentActionLabel,
    isCanvasAgentMediaAction,
    normalizeCanvasAgentAction,
    parseCanvasAgentJson,
    userLikelyRequestedCanvasAction,
    type CanvasAgentAction,
    type CanvasAgentToolResult,
} from "./canvas-agent-tools";

const MAX_AGENT_STEPS = 12;

export type CanvasAgentRuntimeEvent = {
    status: CanvasAssistantMessageStatus;
    label: string;
};

export type RunCanvasAgentInput = {
    config: AiConfig;
    initialState: CanvasAgentState;
    protocolMessages: CanvasAgentProtocolMessage[];
    userText: string;
    references: CanvasAssistantReference[];
    skillsSelected?: boolean;
    activeSkillContents?: Array<{ id: string; source: "system" | "user"; name: string; content: string; hasFiles?: boolean }>;
    enableVideoAnalysis?: boolean;
    screenwriting?: boolean;
    contextCheckpoint?: string;
    preferredJsonMode?: CanvasAgentJsonFallbackMode;
    getContext: (state: CanvasAgentState) => CanvasAgentContext;
    executeAction: (action: CanvasAgentAction, signal?: AbortSignal) => Promise<CanvasAgentToolResult>;
    onEvent?: (event: CanvasAgentRuntimeEvent) => void;
    onReasoning?: (delta: string) => void;
    onText?: (text: string) => void;
    onContextUsage?: (usage: CanvasAgentContextUsage) => void;
    onCheckpoint?: (checkpoint: {
        state: CanvasAgentState;
        protocolMessages: CanvasAgentProtocolMessage[];
        contextCheckpoint?: string;
        jsonFallbackMode?: CanvasAgentJsonFallbackMode;
    }) => void;
    signal?: AbortSignal;
};

export type RunCanvasAgentResult = {
    reply: string;
    state: CanvasAgentState;
    protocolMessages: CanvasAgentProtocolMessage[];
    contextCheckpoint?: string;
    jsonFallbackMode?: CanvasAgentJsonFallbackMode;
};

export function createCanvasAgentState(): CanvasAgentState {
    return {
        phase: "intake",
        approvedNodeIds: [],
        referenceNodeIds: [],
        pendingTaskIds: [],
        completedTaskIds: [],
    };
}

export async function runCanvasAgent(input: RunCanvasAgentInput): Promise<RunCanvasAgentResult> {
    const maxInputTokens = canvasAgentInputBudget(input.config.textModel || input.config.model);
    let state = input.initialState;
    let toolMode: CanvasAgentToolMode = input.preferredJsonMode || "native";
    let usedJsonFallbackMode = input.preferredJsonMode;
    let hasExecutedActions = false;
    let protocolError: string | undefined;
    let expectedAction = false;
    const selectedSkills = input.skillsSelected ? input.activeSkillContents?.map((skill) => skill.name).join("、") : "";
    const requestText = input.userText + (selectedSkills
        ? "\n\n【本条消息引用的 Skill】\n" + selectedSkills
            + "\n用户已通过输入框选择并激活以上 Skill，正文已在系统指令中提供。本条没有具体需求时，只简短确认已加载；有具体需求时，直接按所选 Skill 执行该需求，不额外回复加载确认。无需让用户重新选择这些 Skill。"
        : "");
    let currentUserMessage: CanvasAgentProtocolMessage = { role: "user", content: buildUserContent(requestText, input.references, input.config.textModel || input.config.model) };
    let protocolMessages = [...input.protocolMessages, currentUserMessage];
    let contextCheckpoint = input.contextCheckpoint;
    const activeSkillContents = input.activeSkillContents?.map((skill, index) => `【完整 Skill ${index + 1}：${skill.name}（${skill.source === "system" ? `系统 Skill ID：${skill.id}` : "用户 Skill"}）】\n${skill.content}`).join("\n\n");
    const skillFileToolAvailable = Boolean(input.activeSkillContents?.some((skill) => skill.source === "system" && skill.hasFiles));
    let agentTools = skillFileToolAvailable ? [...CANVAS_AGENT_TOOLS, CANVAS_AGENT_SKILL_FILE_TOOL] : CANVAS_AGENT_TOOLS;
    if (input.enableVideoAnalysis) agentTools = [...agentTools, CANVAS_AGENT_VIDEO_TOOL];

    if (input.screenwriting) agentTools = agentTools.filter((tool) => screenwritingRead(tool.function.name));

    const emitCheckpoint = () => input.onCheckpoint?.({
        state,
        protocolMessages: persistCanvasAgentProtocolMessages(protocolMessages),
        contextCheckpoint,
        jsonFallbackMode: usedJsonFallbackMode,
    });

    const compactHistory = async (currentRoundOnly = false) => {
        const compacted = await compactCanvasAgentHistory({
            protocolMessages,
            contextCheckpoint,
            currentUserMessage,
            currentRoundOnly,
            createCheckpoint: (previousCheckpoint, messages) => requestCanvasAgentCheckpoint({
                config: input.config,
                previousCheckpoint,
                messages: serializeCanvasAgentMessagesForCheckpoint(messages, currentRoundOnly),
                currentRound: currentRoundOnly ? input.userText : undefined,
                signal: input.signal,
            }),
        });
        if (!compacted.compacted) return false;
        if (compacted.currentUserMessage) currentUserMessage = compacted.currentUserMessage;
        protocolMessages = compacted.protocolMessages;
        contextCheckpoint = compacted.contextCheckpoint;
        emitCheckpoint();
        return true;
    };

    const compactForRequest = async () => {
        try {
            if (await compactHistory()) return true;
        } catch (error) {
            if (!isCanvasAgentContextLimitError(error) || !(await compactHistory(true))) throw error;
            return true;
        }
        return compactHistory(true);
    };

    for (let step = 0; step < MAX_AGENT_STEPS; step++) {
        throwIfAborted(input.signal);
        input.onEvent?.({ status: "thinking", label: step ? "正在根据画布结果继续" : "" });
        const context = input.getContext(state);
        const canvasContext = serializeCanvasAgentContext(context);
        const buildPrompt = () => input.screenwriting ? SCREENWRITING_SKILL + "\n" + (activeSkillContents || "") + "\n" + (contextCheckpoint || "") : buildCanvasAgentSkillPrompt(state.phase, input.userText, context, activeSkillContents, contextCheckpoint, skillFileToolAvailable, false)
            + (input.enableVideoAnalysis
                ? "\n\n用户要求看懂视频画面时，对引用的真实节点调用 analyze_video。"
                    + "已有 Skill 可以传真实节点 ID。只把视频用于生成参考时使用原有生成工具。"
                    + "后续动作依赖视频观察时，先单独调用 analyze_video，等结果返回后再调用对应工具。"
                : "");
        let systemPrompt = buildPrompt();
        const nativeTools = toolMode === "native";
        const tools = nativeTools ? agentTools : [];
        const overBudget = () => estimateCanvasAgentInputTokens({ systemPrompt: canvasAgentSystemPrompt(input.config, systemPrompt + "\n\n【当前真实画布上下文 JSON】\n" + canvasContext, nativeTools ? [] : agentTools, nativeTools), messages: protocolMessages, tools }, canvasAgentTokenCalibrationKey(input.config)) >= maxInputTokens * 0.9;
        if (overBudget() && await compactForRequest()) {
            systemPrompt = buildPrompt();
            while (overBudget()) {
                if (!(await compactHistory(true))) break;
            }
        }

        const requestTurn = () => requestCanvasAgentTurn({
            config: input.config,
            systemPrompt,
            canvasContext,
            messages: protocolMessages,
            tools: agentTools,
            toolMode,
            onContextUsage: input.onContextUsage,
            onReasoning: input.onReasoning,
            onText: input.onText,
            signal: input.signal,
        });
        let turn: Awaited<ReturnType<typeof requestCanvasAgentTurn>>;
        let triedHistory = false;
        while (true) {
            try {
                turn = await requestTurn();
                break;
            } catch (error) {
                if (!isCanvasAgentContextLimitError(error)) throw error;
                const compacted = triedHistory ? await compactHistory(true) : await compactForRequest();
                triedHistory = true;
                if (!compacted) throw error;
                systemPrompt = buildPrompt();
            }
        }
        toolMode = turn.toolMode;
        if (!protocolError && !turn.toolError && toolMode === "native" && !turn.toolCalls.length && turn.content.trim() === CANVAS_AGENT_JSON_FALLBACK_SIGNAL) {
            expectedAction = true;
            toolMode = "structured-json";
            step -= 1;
            continue;
        }

        const parsedJson = await parseCanvasAgentJson(turn.content, { allowRepair: toolMode !== "native" });
        if (toolMode !== "native" && parsedJson.parsed) usedJsonFallbackMode = toolMode;
        const assistantToolMessage: CanvasAgentProtocolMessage = {
            role: "assistant",
            content: turn.content || undefined,
            ...(turn.reasoningContent !== undefined ? { reasoningContent: turn.reasoningContent } : {}),
            ...(turn.responseItems?.length ? { responseItems: turn.responseItems } : {}),
            ...(turn.toolCalls.length ? { toolCalls: turn.toolCalls } : {}),
        };
        let nativeActions: CanvasAgentAction[] = [];
        let actionError = turn.toolError || (turn.toolCalls.length
            ? turn.toolCalls.find((toolCall) => toolCall.name !== "present_choices" && toolCall.argumentsError)?.argumentsError
            : parsedJson.error);
        if (!actionError) {
            try {
                nativeActions = turn.toolCalls.map((toolCall) => normalizeCanvasAgentAction(toolCall.name, toolCall.arguments, toolCall.id));
            } catch (error) {
                actionError = error instanceof Error ? error.message : "工具参数无效";
            }
        }
        // Validate the complete batch, including JSON fallback actions, before any tool can run.
        if (input.screenwriting && [...nativeActions, ...parsedJson.actions].some((action) => !screenwritingRead(action.name))) {
            actionError = "编剧模式仅允许读取和讨论，请通过 present_choices 提问或交稿";
        }
        if (!actionError && expectedAction && !nativeActions.length && !parsedJson.actions.length) {
            actionError = "本轮必须返回可执行的画布工具指令";
        }
        if (actionError) {
            input.onText?.("");
            if (protocolError) throw new Error("工具指令仍无效，本批操作未执行：" + actionError);
            protocolError = actionError;
            const feedback = JSON.stringify({
                ok: false,
                code: "invalid_tool_arguments",
                message: actionError + "。本批操作均未执行，未创建节点或提交生成。请按工具定义修正调用；JSON 模式只返回 actions 和 reply，所有工具参数放入 arguments，工具名不得含 Markdown 转义。只修正格式与参数位置，保留完整定稿、已确认总时长和来源引用，不得删减提示词或改用默认时长；不要声称已提交。",
            });
            protocolMessages = [
                ...protocolMessages,
                ...(assistantToolMessage.content || assistantToolMessage.reasoningContent || assistantToolMessage.responseItems?.length || assistantToolMessage.toolCalls?.length ? [assistantToolMessage] : []),
                ...(turn.toolCalls.length
                    ? turn.toolCalls.map((toolCall) => ({ role: "tool" as const, toolCallId: toolCall.id, name: toolCall.name, content: feedback }))
                    : [{ role: "user" as const, content: "工具执行结果（只可依据这些真实结果继续）：\n" + feedback }]),
            ];
            emitCheckpoint();
            step -= 1;
            continue;
        }
        const arrangeRequested = canvasAgentAllowsArrangement(input.userText);
        const requestedActions = nativeActions.length ? nativeActions : parsedJson.actions;
        if (requestedActions.length) input.onText?.("");
        const actions = requestedActions.filter((action) => action.name !== "arrange_nodes" || arrangeRequested);
        const rejectedToolMessages: CanvasAgentProtocolMessage[] = nativeActions.filter((action) => action.name === "arrange_nodes" && !arrangeRequested).map((action) => ({
            role: "tool",
            toolCallId: action.id,
            name: action.name,
            content: JSON.stringify({ ok: false, code: "action_not_requested", message: "用户没有要求整理画布，未执行节点排列" }),
        }));

        if (!actions.length && protocolError) {
            throw new Error("修正后仍未返回可执行的工具指令，本批操作未执行：" + protocolError);
        }

        if (!actions.length && rejectedToolMessages.length) {
            protocolMessages = [
                ...protocolMessages,
                { role: "assistant", content: turn.content || undefined, ...(turn.reasoningContent !== undefined ? { reasoningContent: turn.reasoningContent } : {}), responseItems: turn.responseItems, toolCalls: nativeActions.map((action) => ({ id: action.id, name: action.name, arguments: action.arguments })) },
                ...rejectedToolMessages,
            ];
            emitCheckpoint();
            continue;
        }

        if (!actions.length) {
            const reply = (parsedJson.parsed ? parsedJson.reply : turn.content).trim();
            if (!hasExecutedActions && !reply && userLikelyRequestedCanvasAction(input.userText)) {
                const unsupported = "当前接口没有返回可执行的画布工具指令。请在 Agent 设置中尝试切换 Chat / Responses，或更换支持 Tool Calling 或稳定 JSON 输出的文本模型。";
                protocolMessages = [...protocolMessages, { role: "assistant" as const, content: unsupported }];
                return { reply: unsupported, state, protocolMessages: persistCanvasAgentProtocolMessages(protocolMessages), contextCheckpoint, jsonFallbackMode: usedJsonFallbackMode };
            }
            const finalReply = reply || "我已经读取当前画布。请告诉我下一步要继续完善哪一部分。";
            protocolMessages = [...protocolMessages, { role: "assistant" as const, content: finalReply, ...(turn.responseItems?.length ? { responseItems: turn.responseItems } : {}) }];
            return { reply: finalReply, state, protocolMessages: persistCanvasAgentProtocolMessages(protocolMessages), contextCheckpoint, jsonFallbackMode: usedJsonFallbackMode };
        }

        const canvasActions = actions.filter((action) => action.name !== "present_choices");
        if (canvasActions.length) {
            input.onEvent?.({ status: "running", label: canvasActions.length === 1 ? canvasAgentActionLabel(canvasActions[0]) : "正在执行 " + canvasActions.length + " 个画布操作" });
        }

        const results = await executeActions(actions, state, input.executeAction, input.signal, input.onEvent);
        if (canvasActions.length || results.items.some(({ action, result }) => action.name === "present_choices" && result.ok)) {
            expectedAction = false;
            protocolError = undefined;
            hasExecutedActions = true;
        }
        state = results.state;

        if (nativeActions.length && toolMode === "native") {
            protocolMessages = [
                ...protocolMessages,
                assistantToolMessage,
                ...results.items.map(({ action, result }) => ({
                    role: "tool" as const,
                    toolCallId: action.id,
                    name: action.name,
                    content: JSON.stringify(result),
                })),
                ...rejectedToolMessages,
            ];
        } else {
            protocolMessages = [
                ...protocolMessages,
                assistantToolMessage,
                {
                    role: "user" as const,
                    content: "工具执行结果（只可依据这些真实结果继续）：\n" + JSON.stringify(results.items.map(({ action, result }) => ({ tool: action.name, id: action.id, result }))),
                },
            ];
        }
        emitCheckpoint();
        const choice = results.items.find(({ action, result }) => action.name === "present_choices" && result.ok);
        if (choice && input.screenwriting) {
            const proposal = choice.action.arguments.proposal;
            const reply = typeof proposal === "string" && proposal ? proposal : (parsedJson.parsed ? parsedJson.reply : turn.content).trim();
            return { reply, state, protocolMessages: persistCanvasAgentProtocolMessages(protocolMessages), contextCheckpoint, jsonFallbackMode: usedJsonFallbackMode };
        }
    }

    const reply = "本轮已达到安全操作步数上限，当前已完成的节点和任务都已保存。你可以让我继续下一步。";
    protocolMessages = [...protocolMessages, { role: "assistant" as const, content: reply }];
    return { reply, state, protocolMessages: persistCanvasAgentProtocolMessages(protocolMessages), contextCheckpoint, jsonFallbackMode: usedJsonFallbackMode };
}

export function canvasAgentAllowsArrangement(userText: string) {
    return /整理|排列|排序|对齐|布局|排版|重新摆放/.test(userText) && !/(不要|别|无需|不用).{0,8}(整理|排列|排序|对齐|布局|排版|重新摆放)/.test(userText);
}

export async function executeActions(
    actions: CanvasAgentAction[],
    initialState: CanvasAgentState,
    executeAction: (action: CanvasAgentAction) => Promise<CanvasAgentToolResult>,
    signal?: AbortSignal,
    onEvent?: (event: CanvasAgentRuntimeEvent) => void,
) {
    let state = initialState;
    const executeOne = async (action: CanvasAgentAction) => {
        throwIfAborted(signal);
        if (action.name !== "present_choices") onEvent?.({ status: "running", label: canvasAgentActionLabel(action) });
        try {
            const result = await executeAction(action);
            if (action.name === "set_agent_state" && result.ok) state = applyAgentState(state, action.arguments);
            else state = applyTaskResult(state, result);
            return { action, result };
        } catch (error) {
            return {
                action,
                result: {
                    ok: false,
                    code: "tool_execution_failed",
                    message: error instanceof Error ? error.message : "工具执行失败",
                } satisfies CanvasAgentToolResult,
            };
        }
    };

    const items = actions.every((action) => action.name === "present_choices" || isCanvasAgentMediaAction(action))
        ? await Promise.all(actions.map(executeOne))
        : await actions.reduce<Promise<Array<{ action: CanvasAgentAction; result: CanvasAgentToolResult }>>>(
            async (pending, action) => [...(await pending), await executeOne(action)],
            Promise.resolve([]),
        );
    return { items, state };
}

function buildUserContent(text: string, references: CanvasAssistantReference[], modelName: string): CanvasAgentContent {
    const referenceText = references.length
        ? "\n\n本次输入中的节点占位与真实节点一一对应，请按占位分别理解和操作：" + references.map((item) => `${item.label || item.title} → 节点 ${item.id}（${item.title}）`).join("；")
        : "";
    const imageReferences = references.filter((item) => item.dataUrl && (/^data:image\//.test(item.dataUrl) || /^https?:\/\//.test(item.dataUrl)));
    const imageOrderText = imageReferences.length ? "\n随消息附带的图片顺序：" + imageReferences.map((item, index) => `第 ${index + 1} 张 = ${item.label || item.title}`).join("；") : "";
    const images = supportsCanvasAgentImageInput(modelName)
        ? imageReferences.map((item) => ({ type: "image_url" as const, image_url: { url: item.dataUrl as string } }))
        : [];
    if (!images.length) return text + referenceText;
    return [{ type: "text", text: text + referenceText + imageOrderText }, ...images];
}

function supportsCanvasAgentImageInput(modelName: string) {
    const model = modelName.trim().toLowerCase();
    return model === "mimo-v2.5" || /gpt-(?:4o|4\.1|5)|(?:^|[\\/_-])o[134](?:[\\/_-]|$)|gemini|claude|qwen.*(?:vl|vision)|glm-4v|pixtral|llava|internvl|deepseek.*vl|vision/.test(model);
}

function persistCanvasAgentProtocolMessages(messages: CanvasAgentProtocolMessage[]) {
    return messages.map((message): CanvasAgentProtocolMessage => {
        if ((message.role === "user" || message.role === "system") && Array.isArray(message.content)) {
            const text = message.content
                .filter((item) => item.type === "text")
                .map((item) => item.text)
                .join("\n")
                .trim();
            return { ...message, content: text || "本轮包含图片引用；媒体内容未写入会话记录。" };
        }
        return message;
    });
}

function applyAgentState(state: CanvasAgentState, patch: Record<string, unknown>): CanvasAgentState {
    return {
        ...state,
        phase: typeof patch.phase === "string" ? (patch.phase as CanvasAgentState["phase"]) : state.phase,
        brief: typeof patch.brief === "string" ? patch.brief : state.brief,
        targetDurationSeconds: typeof patch.targetDurationSeconds === "number" ? patch.targetDurationSeconds : state.targetDurationSeconds,
        approvedPlan: typeof patch.approvedPlan === "string" ? patch.approvedPlan : state.approvedPlan,
        approvedNodeIds: Array.isArray(patch.approvedNodeIds) ? (patch.approvedNodeIds as string[]) : state.approvedNodeIds,
        referenceNodeIds: Array.isArray(patch.referenceNodeIds) ? (patch.referenceNodeIds as string[]) : state.referenceNodeIds,
    };
}

function applyTaskResult(state: CanvasAgentState, result: CanvasAgentToolResult): CanvasAgentState {
    const taskId = typeof result.taskId === "string" ? result.taskId : "";
    if (!taskId) return state;
    const completed = result.status === "success" || result.status === "completed";
    const terminal = completed || result.status === "error" || result.status === "failed";
    return {
        ...state,
        pendingTaskIds: terminal ? state.pendingTaskIds.filter((id) => id !== taskId) : [...new Set([...state.pendingTaskIds, taskId])],
        completedTaskIds: completed ? [...new Set([...state.completedTaskIds, taskId])] : state.completedTaskIds,
    };
}

function throwIfAborted(signal?: AbortSignal) {
    if (!signal?.aborted) return;
    const error = new Error("Agent 已停止");
    error.name = "AbortError";
    throw error;
}
