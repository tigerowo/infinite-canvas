"use client";

import { type CSSProperties, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
    History,
    Bot,
    Brain,
    ChevronRight,
    Clapperboard,
    Copy,
    Cpu,
    Gauge,
    Group,
    Image as ImageIcon,
    ArrowLeftRight,
    LoaderCircle,
    Music2,
    PanelRightClose,
    Pencil,
    PlugZap,
    Plus,
    RotateCcw,
    Settings2,
    Sparkles,
    Trash2,
    Type,
    Video,
    X,
} from "lucide-react";
import { App, AutoComplete, Button, Dropdown, Modal, Segmented, Switch, Tooltip } from "antd";
import { motion } from "motion/react";
import { nanoid } from "nanoid";
import ReactMarkdown, { type Components, type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";

import { useCopyText } from "@/hooks/use-copy-text";
import { canvasThemes } from "@/lib/canvas-theme";
import { cn } from "@/lib/utils";
import { fetchSystemAgentSkillFile } from "@/services/api/agent-skills";
import { analyzeCanvasVideo } from "@/services/api/canvas-video-analysis";
import { downloadRemoteMedia, resolveMediaUrl } from "@/services/file-storage";
import { imageToDataUrl } from "@/services/image-storage";
import { useAssetStore } from "@/stores/use-asset-store";
import { useAgentSkillStore } from "@/stores/use-agent-skill-store";
import { useConfigStore, useEffectiveConfig } from "@/stores/use-config-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";
import { createCanvasAgentState, runCanvasAgent } from "../agent/canvas-agent-runtime";
import { useCodexAgent } from "../agent/use-codex-agent";
import type { CanvasAgentContext } from "../agent/canvas-agent-context";
import type { CanvasAgentAction, CanvasAgentToolResult } from "../agent/canvas-agent-tools";
import {
    MAX_CANVAS_AGENT_SKILLS,
    CanvasNodeType,
    type CanvasAgentConfig,
    type CanvasAgentSkillSelection,
    type CanvasAgentState,
    type CanvasAssistantMessage,
    type CanvasAssistantQuestion,
    type CanvasAssistantReference,
    type CanvasAssistantSession,
    type CanvasNodeData,
} from "../types";
import { isCanvasImageNodeType } from "../utils/canvas-panorama";
import { assistantReferenceContentFromNode, buildAllCanvasResourceReferences, type CanvasResourceReference } from "../utils/canvas-resource-references";
import { assistantToPromptReference, CanvasAssistantComposer } from "./canvas-assistant-composer";
import { CanvasCodexConnectView } from "./canvas-codex-connect-view";
import { CanvasPromptChipInput } from "./canvas-prompt-chip-input";

const PANEL_MOTION_MS = 500;
const PANEL_MOTION_SECONDS = PANEL_MOTION_MS / 1000;
const ASSISTANT_NODE_TYPE_META = {
    [CanvasNodeType.Image]: { Icon: ImageIcon, label: "图片" },
    [CanvasNodeType.Panorama]: { Icon: ImageIcon, label: "全景图" },
    [CanvasNodeType.Video]: { Icon: Video, label: "视频" },
    [CanvasNodeType.Audio]: { Icon: Music2, label: "音频" },
    [CanvasNodeType.Text]: { Icon: Type, label: "文本" },
    [CanvasNodeType.Config]: { Icon: Settings2, label: "生成配置" },
    [CanvasNodeType.Director]: { Icon: Clapperboard, label: "导演台" },
    [CanvasNodeType.Group]: { Icon: Group, label: "组" },
};
const ASSISTANT_NODE_STATUS_COLOR: Record<string, string> = {
    success: "#22c55e",
    loading: "#f59e0b",
    error: "#ef4444",
};

type CanvasAssistantPanelProps = {
    canvasId: string;
    nodes: CanvasNodeData[];
    selectedNodeIds: Set<string>;
    referenceNodeClick: { nodeId: string | null; version: number };
    sessions: CanvasAssistantSession[];
    activeSessionId: string | null;
    agentConfig: CanvasAgentConfig;
    width: number;
    onWidthChange: (width: number) => void;
    onFocusNode: (nodeId: string) => void;
    onSessionsChange: (sessions: CanvasAssistantSession[], activeSessionId: string | null) => void;
    onAgentConfigChange: (patch: Partial<CanvasAgentConfig>) => void;
    onPasteImage: (file: File) => void;
    onOpenUpload: () => void;
    onOpenAssets: () => void;
    getAgentContext: (state: CanvasAgentState) => CanvasAgentContext;
    onExecuteAction: (action: CanvasAgentAction, messageReferenceNodeIds: string[]) => Promise<CanvasAgentToolResult>;
    onCollapseStart: () => void;
    onCollapse: () => void;
    initialRequest?: { prompt: string; references: CanvasAssistantReference[]; skills: CanvasAgentSkillSelection[] } | null;
    onInitialRequestConsumed?: () => void;
};

type PendingDeleteConfirmation = {
    title: string;
    resolve: (confirmed: boolean) => void;
};

type PanelCardAction = { label: string; onClick: () => void | Promise<void>; danger?: boolean };
type CodexConfirmation = { id: string; title: string; content: ReactNode; actions: PanelCardAction[] };

export function CanvasAssistantPanel({
    canvasId,
    nodes,
    selectedNodeIds,
    referenceNodeClick,
    sessions,
    activeSessionId,
    agentConfig,
    width,
    onWidthChange,
    onFocusNode,
    onSessionsChange,
    onAgentConfigChange,
    onPasteImage,
    onOpenUpload,
    onOpenAssets,
    getAgentContext,
    onExecuteAction,
    onCollapseStart,
    onCollapse,
    initialRequest,
    onInitialRequestConsumed,
}: CanvasAssistantPanelProps) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const effectiveConfig = useEffectiveConfig();
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const cleanupImages = useAssetStore((state) => state.cleanupImages);
    const { message: appMessage } = App.useApp();
    const mode = agentConfig.mode || "api";
    const abortRef = useRef<AbortController | null>(null);
    const consumedInitialRequestRef = useRef<typeof initialRequest>(null);
    const pendingDeleteRef = useRef<PendingDeleteConfirmation | null>(null);
    const messageListRef = useRef<HTMLDivElement>(null);
    const followMessagesRef = useRef(true);
    const consumedReferenceNodeClickVersionRef = useRef(0);
    const [view, setView] = useState<"chat" | "history" | "connect">("chat");
    const [prompt, setPrompt] = useState("");
    const [isRunning, setIsRunning] = useState(false);
    const [replyPreview, setReplyPreview] = useState<{ id: string; text: string } | null>(null);
    const [checkedChatIds, setCheckedChatIds] = useState<string[]>([]);
    const [deleteChatIds, setDeleteChatIds] = useState<string[]>([]);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [closing, setClosing] = useState(false);
    const [resizing, setResizing] = useState(false);
    const [composerReferenceIds, setComposerReferenceIds] = useState<string[]>([]);
    const [selectedSkills, setSelectedSkills] = useState<CanvasAgentSkillSelection[]>([]);
    const [removedReferenceIds, setRemovedReferenceIds] = useState<Set<string>>(new Set());
    const [pendingDelete, setPendingDelete] = useState<PendingDeleteConfirmation | null>(null);
    const [codexConfirmations, setCodexConfirmations] = useState<CodexConfirmation[]>([]);
    const [initialSession] = useState(() => createSession(mode));
    const lastSessionIds = useRef<Partial<Record<"api" | "codex", string>>>({});
    const drafts = useRef<Partial<Record<"api" | "codex", { prompt: string; references: string[]; skills: CanvasAgentSkillSelection[] }>>>({});
    const safeSessions = sessions.length ? sessions : [initialSession];
    const visibleSessions = safeSessions.filter((session) => (session.provider || "api") === mode);
    const rememberedId = lastSessionIds.current[mode] || activeSessionId;
    const resolvedActiveSessionId = visibleSessions.find((session) => session.id === rememberedId)?.id || visibleSessions[0]?.id || null;
    const sessionsRef = useRef<CanvasAssistantSession[]>(safeSessions);
    const activeSessionIdRef = useRef<string | null>(resolvedActiveSessionId);

    useEffect(() => {
        sessionsRef.current = safeSessions;
        activeSessionIdRef.current = resolvedActiveSessionId;
    }, [resolvedActiveSessionId, sessions]);

    useEffect(() => () => {
        abortRef.current?.abort();
        pendingDeleteRef.current?.resolve(false);
        pendingDeleteRef.current = null;
    }, []);

    const activeSession = visibleSessions.find((session) => session.id === resolvedActiveSessionId) || visibleSessions[0] || null;
    const historySessions = visibleSessions.filter((session) => session.messages.length > 0);
    const messages = activeSession?.messages || [];
    const displayedMessages = replyPreview ? messages.map((message) => message.id === replyPreview.id ? { ...message, text: replyPreview.text } : message) : messages;
    const hasMessages = messages.length > 0;
    const selectedNodeKey = useMemo(() => Array.from(selectedNodeIds).sort().join(","), [selectedNodeIds]);

    const resourceReferences = useMemo(() => buildAllCanvasResourceReferences(nodes), [nodes]);
    const resourceReferenceById = useMemo(() => new Map(resourceReferences.map((reference) => [reference.nodeId, reference])), [resourceReferences]);
    const nodeById = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);
    const videoNodesRef = useRef(nodeById);
    useLayoutEffect(() => { videoNodesRef.current = nodeById; }, [nodeById]);
    const resolveReferences = useCallback((ids: string[]) => ids.flatMap((id) => {
        const node = nodeById.get(id);
        const resource = resourceReferenceById.get(id);
        const reference = node && resource ? nodeToReference(node, resource) : null;
        return reference ? [reference] : [];
    }), [nodeById, resourceReferenceById]);
    const composerReferences = useMemo(() => resolveReferences(composerReferenceIds), [composerReferenceIds, resolveReferences]);
    const pendingReferences = useMemo(() => {
        const pendingClickNodeId = referenceNodeClick.version > consumedReferenceNodeClickVersionRef.current ? referenceNodeClick.nodeId : null;
        return resourceReferences.filter(
            (reference) => selectedNodeIds.has(reference.nodeId) && ((!composerReferenceIds.includes(reference.nodeId) && !removedReferenceIds.has(reference.nodeId)) || reference.nodeId === pendingClickNodeId),
        );
    }, [composerReferenceIds, referenceNodeClick, removedReferenceIds, resourceReferences, selectedNodeIds]);
    const iconButtonStyle = { color: theme.node.muted };
    const settleDeleteConfirmation = (confirmed: boolean) => {
        const pending = pendingDeleteRef.current;
        if (!pending) return;
        pendingDeleteRef.current = null;
        setPendingDelete(null);
        pending.resolve(confirmed);
    };

    useEffect(() => {
        setRemovedReferenceIds(new Set());
    }, [selectedNodeKey]);

    const commitSessions = (nextSessions: CanvasAssistantSession[], nextActiveSessionId = activeSessionIdRef.current) => {
        sessionsRef.current = nextSessions;
        activeSessionIdRef.current = nextActiveSessionId;
        const selected = nextSessions.find((session) => session.id === nextActiveSessionId);
        if (selected) lastSessionIds.current[selected.provider || "api"] = selected.id;
        onSessionsChange(nextSessions, nextActiveSessionId);
    };

    const updateSession = (sessionId: string, updater: (session: CanvasAssistantSession) => CanvasAssistantSession) => {
        commitSessions(sessionsRef.current.map((session) => (session.id === sessionId ? updater(session) : session)));
    };

    const appendMessage = (sessionId: string, message: CanvasAssistantMessage) => {
        updateSession(sessionId, (session) => ({
            ...session,
            title: session.messages.length ? session.title : message.text.slice(0, 18) || "新对话",
            messages: [...session.messages, message],
            updatedAt: new Date().toISOString(),
        }));
    };

    const updateMessage = (sessionId: string, messageId: string, patch: Partial<CanvasAssistantMessage>) => {
        updateSession(sessionId, (session) => ({
            ...session,
            messages: session.messages.map((message) => (message.id === messageId ? { ...message, ...patch } : message)),
            updatedAt: new Date().toISOString(),
        }));
    };

    const startChatSession = () => {
        setSelectedSkills([]);
        if (activeSession && activeSession.messages.length === 0) {
            commitSessions(sessionsRef.current, activeSession.id);
            return;
        }
        const session = createSession(mode);
        commitSessions([session, ...sessionsRef.current], session.id);
    };

    const removeSessions = async (ids: string[]) => {
        const removing = sessionsRef.current.filter((session) => (session.provider || "api") === mode && ids.includes(session.id));
        await Promise.all(removing.filter((session) => session.codexThreadId).map((session) => codex.archive(session.codexThreadId!, session.codexServiceId)));
        const next = sessionsRef.current.filter((session) => !removing.some((item) => item.id === session.id));
        let selected = next.find((session) => session.id === activeSessionIdRef.current)
            || next.find((session) => (session.provider || "api") === mode);
        if (!selected) { selected = createSession(mode); next.unshift(selected); }
        commitSessions(next, selected.id);
        if (!next.some((session) => (session.provider || "api") === mode && session.messages.length)) {
            const draft = drafts.current[mode];
            if (draft?.skills === selectedSkills) draft.skills = [];
            setSelectedSkills((current) => current === selectedSkills ? [] : current);
        }
        cleanupImages({ sessions: next });
        setCheckedChatIds((previous) => previous.filter((id) => !ids.includes(id)));
    };

    const selectComposerSkill = (skill: CanvasAgentSkillSelection) => {
        const existingIndex = selectedSkills.findIndex((selected) => selected.id === skill.id && selected.source === skill.source);
        if (existingIndex >= 0) {
            setSelectedSkills(selectedSkills.map((selected, index) => (index === existingIndex ? skill : selected)));
            return;
        }
        if (selectedSkills.length >= MAX_CANVAS_AGENT_SKILLS) {
            appMessage.warning(`最多选择 ${MAX_CANVAS_AGENT_SKILLS} 个 Skill`);
            return;
        }
        setSelectedSkills([...selectedSkills, skill]);
    };

    const removeComposerSkill = (id: string, source: CanvasAgentSkillSelection["source"]) => {
        setSelectedSkills((current) => current.filter((skill) => skill.id !== id || skill.source !== source));
    };

    const executeCanvasTool = async (action: CanvasAgentAction, messageReferenceNodeIds: string[], activeSkills: CanvasAgentSkillSelection[], provider: "api" | "codex", signal: AbortSignal): Promise<CanvasAgentToolResult> => {
        signal.throwIfAborted();
        if (action.name === "read_skill_file") {
            const skillId = typeof action.arguments.skillId === "string" ? action.arguments.skillId : "";
            const filePath = typeof action.arguments.path === "string" ? action.arguments.path : "";
            const activeSkill = activeSkills.find((skill) => skill.id === skillId && skill.source === "system");
            if (!activeSkill) return { ok: false, code: "skill_not_active", message: "只能读取当前激活的系统 Skill 文件" };
            try {
                const file = await fetchSystemAgentSkillFile(skillId, filePath);
                return { ok: true, skillId, path: file.path, content: file.content };
            } catch (error) {
                return { ok: false, code: "skill_file_not_found", message: error instanceof Error ? error.message : "Skill 文件读取失败" };
            }
        }
        if (action.name !== "delete_node") return onExecuteAction(action, messageReferenceNodeIds);
        const nodeId = typeof action.arguments.nodeId === "string" ? action.arguments.nodeId : "";
        const node = nodes.find((item) => item.id === nodeId);
        let confirmed: boolean;
        if (provider === "codex") {
            confirmed = await confirmCodex(
                `删除「${node?.title || "未命名节点"}」？`,
                <div className="text-xs opacity-55">相关连线和任务记录将按现有逻辑清理</div>,
                signal, "确认删除", "取消", true,
            );
        } else {
            const cancel = () => settleDeleteConfirmation(false);
            signal.addEventListener("abort", cancel, { once: true });
            confirmed = await new Promise<boolean>((resolve) => {
                pendingDeleteRef.current?.resolve(false);
                const pending = { title: node?.title || "未命名节点", resolve };
                pendingDeleteRef.current = pending;
                setPendingDelete(pending);
            });
            signal.removeEventListener("abort", cancel);
        }
        signal.throwIfAborted();
        return confirmed ? onExecuteAction(action, messageReferenceNodeIds) : { ok: false, code: "delete_cancelled", message: "用户取消删除，原节点已保留" };
    };

    const confirmCodex = (title: string, content: ReactNode, signal: AbortSignal, okText = "允许一次", cancelText = "拒绝", danger = false) => new Promise<boolean>((resolve) => {
        const finish = (allowed: boolean) => { signal.removeEventListener("abort", cancel); setCodexConfirmations((current) => current.filter((item) => item !== confirmation)); resolve(allowed); };
        const cancel = () => finish(false);
        const confirmation = { id: nanoid(), title, content, actions: [{ label: cancelText, onClick: cancel }, { label: okText, danger, onClick: () => finish(true) }] };
        setCodexConfirmations((current) => [...current, confirmation]);
        signal.addEventListener("abort", cancel, { once: true });
        if (signal.aborted) cancel();
    });
    const codex = useCodexAgent({
        canvasId,
        onBootstrap: () => { if (mode === "api") switchMode(); else setView("chat"); },
        readVideo: async (nodeId, signal) => {
            const node = videoNodesRef.current.get(nodeId);
            const metadata = node?.metadata;
            if (node?.type !== CanvasNodeType.Video || (!metadata?.content && !metadata?.storageKey)) {
                throw new Error("请选择当前画布上已有视频的节点");
            }
            const token = useUserStore.getState().token;
            const source = await resolveMediaUrl(metadata.storageKey, metadata.content || "");
            signal.throwIfAborted();
            if (!source) throw new Error("找不到原视频");
            const video = await downloadRemoteMedia(source, { signal, direct: true }).catch((error) => {
                const url = new URL(source, location.href);
                if (signal.aborted || !(error instanceof TypeError) ||
                    !["http:", "https:"].includes(url.protocol) || url.origin === location.origin) throw error;
                return url.href;
            });
            if (useUserStore.getState().token !== token) throw new Error("登录状态已变化，请重新发起视频分析");
            return video;
        },
        executeTool: async (action, signal) => {
            if (action.name === "arrange_nodes" && !(await confirmCodex("允许 Codex 整理画布？", <pre className="whitespace-pre-wrap break-words text-xs">{JSON.stringify(action.arguments, null, 2)}</pre>, signal))) return { ok: false, code: "action_not_requested", message: "未允许整理画布" };
            return executeCanvasTool(action, [], [], "codex", signal);
        },
        onApproval: async ({ method, params }, signal) => {
            if (method === "mcpServer/elicitation/request") {
                const detail = typeof params.message === "string" ? params.message.trim() : "";
                appMessage.info(`Codex 工具请求了额外信息${detail ? `（${detail}）` : ""}，本次请求已取消`);
                return { action: "decline", content: null };
            }
            const questions = method === "item/tool/requestUserInput"
                ? params.questions as Array<{ id: string; question: string; options?: Array<{ label: string; description?: string }> }> : null;
            const answers: Record<string, { answers: string[] }> = {};
            const accepted = await confirmCodex(
                questions ? "Codex 需要补充信息" : "Codex 请求授权",
                questions ? <div className="space-y-3">{questions.map((question) => <div key={question.id}>
                    <div className="mb-1 text-sm">{question.question}</div>
                    <AutoComplete className="w-full" aria-label={question.question} options={question.options?.map((option) => ({ value: option.label, label: option.description ? `${option.label}：${option.description}` : option.label }))} onChange={(value) => { answers[question.id] = { answers: [value] }; }} />
                </div>)}</div> : <pre className="whitespace-pre-wrap break-words text-xs">{JSON.stringify(params, null, 2)}</pre>,
                signal, questions ? "提交" : "允许一次", questions ? "取消" : "拒绝",
            );
            return questions ? { answers: accepted ? answers : {} } : method === "item/permissions/requestApproval"
                ? { permissions: accepted ? params.permissions || {} : {}, scope: "turn" }
                : { decision: accepted ? "accept" : "decline" };
        },
    });
    const switchMode = () => {
        if (isRunning) return;
        const next = mode === "api" ? "codex" : "api";
        if (activeSessionIdRef.current) lastSessionIds.current[mode] = activeSessionIdRef.current;
        drafts.current[mode] = { prompt, references: composerReferenceIds, skills: selectedSkills };
        const nextSessions = sessionsRef.current.filter((session) => (session.provider || "api") === next);
        commitSessions(sessionsRef.current, nextSessions.find((session) => session.id === lastSessionIds.current[next])?.id || nextSessions[0]?.id || null);
        onAgentConfigChange({ mode: next });
        setView("chat");
        setPrompt(drafts.current[next]?.prompt || "");
        setComposerReferenceIds(drafts.current[next]?.references || []);
        setRemovedReferenceIds(new Set());
        setSelectedSkills(drafts.current[next]?.skills || []);
        setCheckedChatIds([]);
        setDeleteChatIds([]);
    };
    const codexModel = codex.models.find((item) => item.model === agentConfig.codexModel) || codex.models.find((item) => item.isDefault) || codex.models[0];
    const effortLabels: Record<string, string> = { none: "不推理", minimal: "最低", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最大", ultra: "超高" };
    const codexEffort = agentConfig.codexEffort || codexModel?.defaultReasoningEffort;
    const showCodexConnection = mode === "codex" && (view === "connect" || (view === "chat" && codex.status !== "ready"));
    useEffect(() => {
        followMessagesRef.current = true;
    }, [resolvedActiveSessionId, view, showCodexConnection]);
    useEffect(() => {
        if (view !== "chat" || showCodexConnection) return;
        const frame = window.requestAnimationFrame(() => {
            const element = messageListRef.current;
            if (element && followMessagesRef.current) element.scrollTop = element.scrollHeight;
        });
        return () => window.cancelAnimationFrame(frame);
    }, [displayedMessages, view, showCodexConnection, resolvedActiveSessionId]);
    const codexControls = mode === "codex" ? (
        <>
            <Dropdown trigger={["click"]} placement="topLeft" disabled={isRunning || !codex.models.length} menu={{ selectable: true, selectedKeys: codexModel ? [codexModel.model] : [], items: codex.models.map((item) => ({ key: item.model, label: item.displayName })), onClick: ({ key }) => onAgentConfigChange({ codexModel: key, codexEffort: undefined }) }}>
                <Button type="text" className="!h-9 !min-w-8 !shrink-0 !px-2" style={{ color: theme.node.text }} icon={<Cpu className="size-4" />} aria-label="选择 Codex 模型"><span className="hidden max-w-28 truncate @[660px]:inline">{codexModel?.displayName || "选择模型"}</span></Button>
            </Dropdown>
            <Dropdown trigger={["click"]} placement="topLeft" disabled={isRunning || !codexModel?.supportedReasoningEfforts.length} menu={{ selectable: true, selectedKeys: codexEffort ? [codexEffort] : [], items: codexModel?.supportedReasoningEfforts.map((item) => ({ key: item.reasoningEffort, label: effortLabels[item.reasoningEffort] || item.reasoningEffort })), onClick: ({ key }) => onAgentConfigChange({ codexEffort: key }) }}>
                <Button type="text" className="!h-9 !min-w-8 !shrink-0 !px-2" style={{ color: theme.node.text }} icon={<Gauge className="size-4" />} aria-label="选择 Codex 推理强度"><span className="hidden @[660px]:inline">{effortLabels[codexEffort || ""] || codexEffort}</span></Button>
            </Dropdown>
        </>
    ) : undefined;

    const sendMessage = async (text: string, savedReferences?: CanvasAssistantReference[], skillOverride?: CanvasAgentSkillSelection[] | null, showSelectedSkills = skillOverride === undefined && selectedSkills.length > 0) => {
        if (abortRef.current) return;
        if (mode === "codex" && codex.status !== "ready") { setView("connect"); appMessage.info("请先连接本地 Codex 服务"); return; }
        const session = activeSession || createSession(mode);
        const activeSkills = skillOverride !== undefined ? skillOverride || [] : selectedSkills.length ? selectedSkills : session.activeSkills || [];
        let activeSkillContents: Array<{ id: string; source: CanvasAgentSkillSelection["source"]; name: string; content: string; hasFiles?: boolean }> = [];

        if (activeSkills.length) {
            const skillStore = useAgentSkillStore.getState();
            if (!skillStore.systemSkills.length && !skillStore.userSkills.length) {
                try {
                    await skillStore.loadSkills();
                } catch (error) {
                    appMessage.error(error instanceof Error ? error.message : "Skill 加载失败");
                    return;
                }
            }
            const availableSkills = [...useAgentSkillStore.getState().systemSkills, ...useAgentSkillStore.getState().userSkills];
            const latestSkills = activeSkills.map((selected) => availableSkills.find((skill) => skill.id === selected.id && skill.source === selected.source && skill.enabled));
            const unavailableSkill = activeSkills.find((_, index) => !latestSkills[index]);
            if (unavailableSkill) {
                appMessage.error(`Skill「${unavailableSkill.name}」已不可用，请重新选择`);
                return;
            }
            activeSkillContents = latestSkills.map((skill) => ({ id: skill!.id, source: skill!.source, name: skill!.name, content: skill!.content, hasFiles: skill!.hasFiles }));
        }

        if (!activeSession) commitSessions([session, ...sessionsRef.current], session.id);
        updateSession(session.id, (current) => ({
            ...current,
            activeSkills,
            updatedAt: new Date().toISOString(),
        }));

        const references = savedReferences || composerReferences;
        const messageReferenceNodeIds = references.map((reference) => reference.id);
        const userMessage: CanvasAssistantMessage = { id: nanoid(), role: "user", text, references, skills: activeSkills, skillsSelected: showSelectedSkills, status: "success" };
        const assistantId = nanoid();
        let reasoning = "";
        let questions: CanvasAssistantQuestion[] | undefined;
        followMessagesRef.current = true;
        appendMessage(session.id, userMessage);
        appendMessage(session.id, { id: assistantId, role: "assistant", text: "", status: "thinking" });
        setPrompt("");
        setComposerReferenceIds([]);
        setSelectedSkills([]);
        setRemovedReferenceIds(new Set(selectedNodeIds));

        const requestConfig = {
            ...effectiveConfig,
            model: effectiveConfig.textModel || effectiveConfig.model,
            apiMode: agentConfig.textApiMode,
            textStreaming: agentConfig.textStreaming === true,
            textReasoningEnabled: agentConfig.textReasoningEnabled === true,
            activeChannelId: effectiveConfig.textChannelId || effectiveConfig.activeChannelId,
            textChannelId: effectiveConfig.textChannelId,
        };
        const jsonToolFallbackKey = [requestConfig.apiMode || "chat", requestConfig.textChannelId || requestConfig.activeChannelId || requestConfig.baseUrl, requestConfig.model].join("|");
        if (mode === "api" && !isAiConfigReady(requestConfig, requestConfig.model)) {
            updateMessage(session.id, assistantId, {
                text: "全局文本模型尚未配置完成。请先从应用原有的全局配置入口选择文本模型和渠道，然后再继续。",
                status: "error",
                activity: undefined,
            });
            return;
        }

        const controller = new AbortController();
        const { token: initialToken, user: initialUser } = useUserStore.getState();
        const videoAnalysisSkill = activeSkillContents.some(({ content }) => /\banalyze_video\b/.test(content));
        const enableVideoAnalysis = mode === "api" &&
            Boolean(initialToken && initialUser && initialUser.role !== "guest") &&
            (references.some(({ type }) => type === CanvasNodeType.Video) || videoAnalysisSkill);
        let stopWatchingVideoAccount: (() => void) | undefined;
        abortRef.current = controller;
        setIsRunning(true);
        try {
            const modelReferences = await Promise.all(
                references.map(async (reference) => {
                    if (!reference.dataUrl) return reference;
                    try {
                        return { ...reference, dataUrl: await imageToDataUrl(reference) };
                    } catch {
                        return reference;
                    }
                }),
            );
            const run = mode === "codex" ? (input: Parameters<typeof runCanvasAgent>[0]) => codex.run({
                ...input, threadId: session.codexThreadId, serviceId: session.codexServiceId, model: codexModel?.model, effort: codexEffort,
                skillsSelected: input.skillsSelected || skillOverride !== undefined,
                onThread: (codexThreadId, codexServiceId) => updateSession(session.id, (current) => ({ ...current, codexThreadId, codexServiceId })),
                onText: (text) => updateMessage(session.id, assistantId, { text }),
            }) : runCanvasAgent;
            const result = await run({
                config: requestConfig,
                initialState: session.agentState,
                protocolMessages: session.protocolMessages,
                userText: text,
                references: modelReferences,
                activeSkillContents,
                ...(enableVideoAnalysis ? { enableVideoAnalysis: true } : {}),
                skillsSelected: userMessage.skillsSelected,
                contextCheckpoint: session.contextCheckpoint,
                preferredJsonMode: session.jsonToolFallbackKey === jsonToolFallbackKey ? session.jsonToolFallbackMode || "structured-json" : undefined,
                getContext: getAgentContext,
                executeAction: async (action, signal = controller.signal) => {
                    if (action.name === "present_choices") {
                        signal.throwIfAborted();
                        const next = action.arguments.questions as CanvasAssistantQuestion[];
                        if (!next.length) return { ok: false, code: "invalid_choices", message: "每道题至少需要两个选项" };
                        questions = next;
                        return { ok: true };
                    }
                    if (mode !== "api" || action.name !== "analyze_video") {
                        return executeCanvasTool(action, messageReferenceNodeIds, activeSkills, mode, signal);
                    }
                    signal.throwIfAborted();
                    const { nodeId, question, startMs, endMs, detailed } = action.arguments as {
                        nodeId: string; question: string; startMs?: number; endMs?: number; detailed?: boolean;
                    };
                    if (!enableVideoAnalysis || (!videoAnalysisSkill && !messageReferenceNodeIds.includes(nodeId))) {
                        return { ok: false, code: "video_reference_required", message: "请引用需要分析的视频" };
                    }
                    const node = videoNodesRef.current.get(nodeId);
                    const metadata = node?.metadata;
                    if (node?.type !== CanvasNodeType.Video || (!metadata?.content && !metadata?.storageKey)) {
                        return { ok: false, code: "video_required", message: "请选择当前画布上已有视频的节点" };
                    }
                    const { token, user } = useUserStore.getState();
                    if (!token || !user || user.role === "guest") {
                        return { ok: false, code: "login_required", message: "请先登录再分析视频" };
                    }
                    if (token !== initialToken) {
                        return { ok: false, code: "login_changed", message: "登录状态已变化，请重新发起视频分析" };
                    }
                    stopWatchingVideoAccount ??= useUserStore.subscribe((state) => {
                        if (state.token !== token) controller.abort(new DOMException("登录状态已变化", "AbortError"));
                    });
                    return analyzeCanvasVideo({
                        config: requestConfig,
                        signal,
                        token,
                        nodeId,
                        source: metadata.content || "",
                        storageKey: metadata.storageKey,
                        question,
                        startMs,
                        endMs,
                        detailed,
                    });
                },
                signal: controller.signal,
                onEvent: (event) => updateMessage(session.id, assistantId, { status: event.status, activity: event.label }),
                onText: mode === "api" && requestConfig.textStreaming
                    ? (text) => setReplyPreview(text ? { id: assistantId, text } : null)
                    : undefined,
                onReasoning: (delta) => {
                    reasoning += delta;
                    updateMessage(session.id, assistantId, { reasoning });
                },
                onContextUsage: (usage) => updateSession(session.id, (current) => ({ ...current, contextUsage: usage })),
                onCheckpoint: (checkpoint) =>
                    updateSession(session.id, (current) => ({
                        ...current,
                        agentState: checkpoint.state,
                        protocolMessages: checkpoint.protocolMessages,
                        contextCheckpoint: checkpoint.contextCheckpoint,
                        jsonToolFallbackKey: checkpoint.jsonFallbackMode ? jsonToolFallbackKey : undefined,
                        jsonToolFallbackMode: checkpoint.jsonFallbackMode,
                        updatedAt: new Date().toISOString(),
                    })),
            });
            updateSession(session.id, (current) => ({
                ...current,
                agentState: result.state,
                protocolMessages: result.protocolMessages,
                contextCheckpoint: result.contextCheckpoint,
                jsonToolFallbackKey: result.jsonFallbackMode ? jsonToolFallbackKey : undefined,
                jsonToolFallbackMode: result.jsonFallbackMode,
                messages: current.messages.map((message) =>
                    message.id === assistantId ? {
                        ...message,
                        text: controller.signal.aborted ? message.text : result.reply,
                        questions: controller.signal.aborted ? undefined : questions,
                        status: "success",
                        activity: undefined,
                    } : message,
                ),
                updatedAt: new Date().toISOString(),
            }));
        } catch (error) {
            const stopped = error instanceof Error && error.name === "AbortError";
            updateMessage(session.id, assistantId, {
                ...(stopped || controller.signal.aborted ? {} : { text: error instanceof Error ? error.message : "Agent 执行失败" }),
                status: stopped ? "waiting" : "error",
                activity: undefined,
            });
        } finally {
            setReplyPreview(null);
            stopWatchingVideoAccount?.();
            if (abortRef.current === controller) abortRef.current = null;
            setIsRunning(false);
        }
    };

    useEffect(() => {
        if (!initialRequest || consumedInitialRequestRef.current === initialRequest) return;
        consumedInitialRequestRef.current = initialRequest;
        onInitialRequestConsumed?.();
        void sendMessage(initialRequest.prompt, initialRequest.references, initialRequest.skills, initialRequest.skills.length > 0);
    }, [initialRequest, onInitialRequestConsumed]);

    const submit = async (nextPrompt = prompt, referenceIds = composerReferenceIds) => {
        const text = nextPrompt.trim();
        if ((!text && !selectedSkills.length) || isRunning) return;
        await sendMessage(text, resolveReferences(referenceIds));
    };

    const retryMessage = (message: CanvasAssistantMessage) => {
        const index = messages.findIndex((item) => item.id === message.id);
        const user = messages.slice(0, index).findLast((item) => item.role === "user");
        if (user) void sendMessage(user.text, user.references, user.skills || [], user.skillsSelected);
    };

    const startResize = () => {
        const move = (event: MouseEvent) => onWidthChange(Math.min(760, Math.max(320, window.innerWidth - event.clientX)));
        const stop = () => {
            setResizing(false);
            document.body.style.cursor = "";
            document.body.style.userSelect = "";
            document.removeEventListener("mousemove", move);
            document.removeEventListener("mouseup", stop);
        };
        setResizing(true);
        document.body.style.cursor = "col-resize";
        document.body.style.userSelect = "none";
        document.addEventListener("mousemove", move);
        document.addEventListener("mouseup", stop);
    };

    const collapse = () => {
        setClosing(true);
        onCollapseStart();
        window.setTimeout(onCollapse, PANEL_MOTION_MS);
    };

    return (
        <motion.div
            className="flex shrink-0"
            initial={{ width: 0, opacity: 0 }}
            animate={{ width: closing ? 0 : width + 1, opacity: closing ? 0 : 1 }}
            transition={{ duration: resizing ? 0 : PANEL_MOTION_SECONDS, ease: [0.22, 1, 0.36, 1] }}
            style={{ overflow: "clip", pointerEvents: closing ? "none" : undefined }}
        >
            <motion.aside
                data-canvas-agent-panel
                className="relative flex shrink-0 flex-col border-l"
                initial={{ x: 48 }}
                animate={{ x: closing ? 28 : 0 }}
                transition={{ duration: resizing ? 0 : PANEL_MOTION_SECONDS, ease: [0.22, 1, 0.36, 1] }}
                style={{ width, background: theme.node.panel, borderColor: theme.node.stroke, color: theme.node.text }}
            >
                <button type="button" className="absolute inset-y-0 left-0 z-40 w-4 -translate-x-1/2 cursor-col-resize" onMouseDown={(event) => { event.preventDefault(); startResize(); }} aria-label="调整右侧面板宽度" />
                <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3" style={{ borderColor: theme.node.stroke }}>
                    <div className="flex items-center gap-2 text-sm font-medium">
                        <Bot className="size-4" />
                        {view === "history" ? "历史记录" : mode === "codex" ? "Codex" : "创作 Agent"}
                        <Tooltip title={mode === "codex" ? "切换回创作 Agent" : "切换到 Codex"}>
                            <Button size="small" className="!h-7 !rounded-md !px-2.5 !shadow-none" style={{ font: "inherit", color: theme.node.text, background: "transparent", borderColor: theme.node.stroke }} icon={<ArrowLeftRight className="size-3.5" />} disabled={isRunning} onClick={switchMode}>{mode === "codex" ? "创作 Agent" : "Codex"}</Button>
                        </Tooltip>
                    </div>
                    <div className="flex items-center gap-1">
                        {mode === "codex" ? <Tooltip title="连接教程"><Button type="text" shape="circle" className="!h-8 !w-8 !min-w-8" style={iconButtonStyle} icon={<PlugZap className="size-4" />} aria-label="连接教程" disabled={isRunning} onClick={() => { setView("connect"); messageListRef.current?.scrollTo({ top: 0 }); }} /></Tooltip> : null}
                        {view === "history" ? (
                            <>
                                <Tooltip title="删除选中">
                                    <Button type="text" shape="circle" className="!h-8 !w-8 !min-w-8" style={iconButtonStyle} icon={<Trash2 className="size-4" />} disabled={!checkedChatIds.length} onClick={() => setDeleteChatIds(checkedChatIds)} />
                                </Tooltip>
                                <Tooltip title="删除全部">
                                    <Button type="text" shape="circle" className="!h-8 !w-8 !min-w-8" style={iconButtonStyle} icon={<X className="size-4" />} disabled={!historySessions.length} onClick={() => setDeleteChatIds(historySessions.map((session) => session.id))} />
                                </Tooltip>
                            </>
                        ) : null}
                        <Tooltip title={view === "history" ? "返回对话" : "历史记录"}>
                            <Button type="text" shape="circle" className="!h-8 !w-8 !min-w-8" style={iconButtonStyle} icon={<History className="size-4" />} onClick={() => setView(view === "history" ? "chat" : "history")} />
                        </Tooltip>
                        <Tooltip title="新对话">
                            <Button
                                type="text"
                                shape="circle"
                                className="!h-8 !w-8 !min-w-8"
                                style={iconButtonStyle}
                                icon={<Plus className="size-4" />}
                                disabled={!hasMessages}
                                onClick={() => {
                                    startChatSession();
                                    setView("chat");
                                }}
                            />
                        </Tooltip>
                        <Tooltip title="Agent 设置">
                            <Button type="text" shape="circle" className="!h-8 !w-8 !min-w-8" style={iconButtonStyle} icon={<Settings2 className="size-4" />} onClick={() => setSettingsOpen(true)} />
                        </Tooltip>
                        <Tooltip title="收起对话">
                            <Button type="text" shape="circle" className="!h-8 !w-8 !min-w-8" style={iconButtonStyle} icon={<PanelRightClose className="size-4" />} onClick={collapse} />
                        </Tooltip>
                    </div>
                </div>

                <div
                    ref={messageListRef}
                    className="thin-scrollbar min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4"
                    onScroll={(event) => {
                        if (view !== "chat" || showCodexConnection) return;
                        const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
                        followMessagesRef.current = scrollHeight - scrollTop - clientHeight <= 2;
                    }}
                >
                    {showCodexConnection ? <CanvasCodexConnectView agent={codex} onChat={() => setView("chat")} /> : view === "history" ? (
                        <AssistantHistory
                            sessions={historySessions}
                            activeSession={activeSession}
                            checkedIds={checkedChatIds.filter((id) => historySessions.some((session) => session.id === id))}
                            onToggleChecked={(id, checked) => setCheckedChatIds((previous) => (checked ? [...new Set([...previous, id])] : previous.filter((item) => item !== id)))}
                            onOpen={(id) => {
                                commitSessions(sessionsRef.current, id);
                                setSelectedSkills([]);
                                setView("chat");
                            }}
                            onRename={(id, title) => updateSession(id, (session) => ({ ...session, title, updatedAt: new Date().toISOString() }))}
                            onDelete={(id) => setDeleteChatIds([id])}
                        />
                    ) : messages.length ? (
                        <AssistantMessages messages={displayedMessages} nodeById={nodeById} onFocusNode={onFocusNode} onRetry={retryMessage} onSubmitChoice={!isRunning ? submit : undefined} />
                    ) : (
                        <div className="flex h-full flex-col items-center justify-center px-8 text-center">
                            <div className="grid size-12 place-items-center rounded-2xl" style={{ background: theme.node.fill }}>
                                <Sparkles className="size-5" />
                            </div>
                            <div className="mt-4 text-base font-medium">从一个想法开始</div>
                            <div className="mt-2 max-w-[260px] text-sm leading-6 opacity-55">描述故事、宣传片或现有素材，Agent 会与你沟通并直接操作当前画布</div>
                        </div>
                    )}
                </div>

                {(mode === "api" ? pendingDelete : codexConfirmations.length) ? (
                    <div className="thin-scrollbar max-h-[50%] shrink-0 space-y-2 overflow-y-auto pb-2">
                        {mode === "api" && pendingDelete ? <AssistantPanelCard title={`删除「${pendingDelete.title}」？`} actions={[
                            { label: "取消", onClick: () => settleDeleteConfirmation(false) },
                            { label: "确认删除", danger: true, onClick: () => settleDeleteConfirmation(true) },
                        ]}><div className="text-xs opacity-55">相关连线和任务记录将按现有逻辑清理</div></AssistantPanelCard> : null}
                        {mode === "codex" ? codexConfirmations.map((confirmation) => <AssistantPanelCard key={confirmation.id} title={confirmation.title} actions={confirmation.actions}>{confirmation.content}</AssistantPanelCard>) : null}
                    </div>
                ) : null}
                {view === "chat" && !showCodexConnection ? (
                    <CanvasAssistantComposer
                        prompt={prompt}
                        isRunning={isRunning}
                        codexControls={codexControls}
                        contextUsage={mode !== "codex" || activeSession?.contextUsage?.threadId === activeSession?.codexThreadId ? activeSession?.contextUsage : undefined}
                        references={composerReferences}
                        availableReferences={resourceReferences}
                        pendingReferences={pendingReferences}
                        selectedSkills={selectedSkills}
                        agentConfig={agentConfig}
                        onAgentConfigChange={onAgentConfigChange}
                        onPromptChange={setPrompt}
                        onSkillSelect={selectComposerSkill}
                        onSkillsChange={setSelectedSkills}
                        onSkillRemove={removeComposerSkill}
                        onReferenceIdsChange={(ids) => {
                            consumedReferenceNodeClickVersionRef.current = referenceNodeClick.version;
                            const removedSelectedIds = composerReferenceIds.filter((id) => selectedNodeIds.has(id) && !ids.includes(id));
                            if (removedSelectedIds.length) setRemovedReferenceIds((previous) => new Set([...previous, ...removedSelectedIds]));
                            setComposerReferenceIds(ids);
                        }}
                        onSubmit={submit}
                        onStop={() => abortRef.current?.abort()}
                        onOpenUpload={onOpenUpload}
                        onOpenAssets={onOpenAssets}
                        onPasteImage={onPasteImage}
                    />
                ) : null}

                <Modal
                    title="Agent 设置"
                    open={settingsOpen}
                    centered
                    width={520}
                    onCancel={() => setSettingsOpen(false)}
                    footer={<Button type="primary" onClick={() => setSettingsOpen(false)}>完成</Button>}
                >
                    {mode !== "codex" ? <div className="flex items-center justify-between gap-6 py-2">
                        <div className="min-w-0">
                            <div className="text-sm font-medium">文本接口</div>
                            <div className="mt-1 text-xs leading-5 opacity-55">选择使用 Chat Completions 或 Responses 接口</div>
                        </div>
                        <Segmented
                            value={agentConfig.textApiMode}
                            options={[{ label: "Chat", value: "chat" }, { label: "Responses", value: "responses" }]}
                            onChange={(textApiMode) => onAgentConfigChange({ textApiMode: textApiMode as CanvasAgentConfig["textApiMode"] })}
                        />
                    </div> : null}
                    {mode !== "codex" ? <div className="flex items-center justify-between gap-6 py-2">
                        <div className="min-w-0">
                            <div className="text-sm font-medium">流式响应</div>
                            <div className="mt-1 text-xs leading-5 opacity-55">开启后以流式读取文本模型回复</div>
                        </div>
                        <Switch checked={agentConfig.textStreaming === true} onChange={(textStreaming) => onAgentConfigChange({ textStreaming })} />
                    </div> : null}
                    <div className="flex items-center justify-between gap-6 py-2">
                        <div className="min-w-0">
                            <div className="text-sm font-medium">自动生成图片/视频/音频</div>
                            <div className="mt-1 text-xs leading-5 opacity-55">开启后，Agent 可直接提交图片/视频/音频生成，无需再次确认</div>
                        </div>
                        <Switch checked={agentConfig.autoGenerateMedia} onChange={(autoGenerateMedia) => onAgentConfigChange({ autoGenerateMedia })} />
                    </div>
                </Modal>

                <Modal
                    title="删除对话记录？"
                    open={deleteChatIds.length > 0}
                    centered
                    onCancel={() => setDeleteChatIds([])}
                    footer={
                        <>
                            <Button onClick={() => setDeleteChatIds([])}>取消</Button>
                            <Button
                                danger
                                type="primary"
                                onClick={async () => {
                                    try {
                                        await removeSessions(deleteChatIds);
                                        setDeleteChatIds((current) => current === deleteChatIds ? [] : current);
                                    } catch (error) { appMessage.error(error instanceof Error ? error.message : "删除会话失败"); }
                                }}
                            >
                                删除
                            </Button>
                        </>
                    }
                >
                    <p className="text-sm opacity-60">将删除 {deleteChatIds.length} 条对话记录，此操作不可撤销</p>
                </Modal>
            </motion.aside>
        </motion.div>
    );
}

function AssistantPanelCard({ title, children, actions }: { title: string; children: ReactNode; actions: PanelCardAction[] }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    return <section className="mx-2 overflow-hidden rounded-xl border" style={{ background: theme.node.fill, borderColor: theme.node.stroke }} aria-label={title}>
        <div className="min-w-0 px-3 py-2.5">
            <div className="break-words text-sm font-medium">{title}</div>
            <div className="mt-1">{children}</div>
        </div>
        <div className="flex border-t" style={{ borderColor: theme.node.stroke }}>
            {actions.map((action, index) => <button key={action.label} type="button" className={cn("h-9 min-w-0 flex-1 cursor-pointer bg-transparent text-sm", index > 0 && "border-l", action.danger && "font-medium")} style={{ borderColor: theme.node.stroke, color: action.danger ? "#ef4444" : theme.node.text }} onClick={action.onClick}>{action.label}</button>)}
        </div>
    </section>;
}

const ASSISTANT_MARKDOWN_COMPONENTS: Components = {
    a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer" className="font-medium underline underline-offset-4" />,
};

function AssistantMarkdown({ children, components }: { children: string; components: Components }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];

    return (
        <div
            className={cn(
                "min-w-0 whitespace-normal break-words",
                "[&_p]:my-2 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0",
                "[&_h1]:mb-2 [&_h1]:mt-4 [&_h1]:text-lg [&_h1]:font-semibold [&_h1:first-child]:mt-0",
                "[&_h2]:mb-2 [&_h2]:mt-4 [&_h2]:text-base [&_h2]:font-semibold [&_h2:first-child]:mt-0",
                "[&_h3]:mb-1.5 [&_h3]:mt-3 [&_h3]:font-semibold [&_h3:first-child]:mt-0",
                "[&_h4]:my-2 [&_h4]:font-semibold",
                "[&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:pl-5 [&_li]:my-1",
                "[&_blockquote]:my-2 [&_blockquote]:border-l-2 [&_blockquote]:border-[color:var(--agent-markdown-border)] [&_blockquote]:pl-3 [&_blockquote]:opacity-80",
                "[&_hr]:my-3 [&_hr]:border-0 [&_hr]:border-t [&_hr]:border-[color:var(--agent-markdown-border)]",
                "[&_code]:rounded [&_code]:bg-[var(--agent-markdown-surface)] [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[0.85em]",
                "[&_pre]:my-2 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:bg-[var(--agent-markdown-surface)] [&_pre]:p-3",
                "[&_pre_code]:bg-transparent [&_pre_code]:p-0",
                "[&_table]:my-2 [&_table]:w-full [&_table]:border-collapse [&_th]:border-b [&_th]:border-[color:var(--agent-markdown-border)] [&_th]:px-2 [&_th]:py-1.5 [&_th]:text-left [&_td]:border-b [&_td]:border-[color:var(--agent-markdown-border)] [&_td]:px-2 [&_td]:py-1.5",
            )}
            style={
                {
                    "--agent-markdown-surface": theme.toolbar.itemHover,
                    "--agent-markdown-border": theme.node.stroke,
                } as CSSProperties
            }
        >
            <ReactMarkdown remarkPlugins={[remarkGfm]} components={components} skipHtml>
                {children}
            </ReactMarkdown>
        </div>
    );
}

function getAssistantCanvasNode(node: ExtraProps["node"], text: string, nodeById: ReadonlyMap<string, CanvasNodeData>) {
    return node?.position?.start.line === node?.position?.end.line ? nodeById.get(text.trim()) : undefined;
}

function AssistantChoiceCard({ questions, onSubmit }: { questions: CanvasAssistantQuestion[]; onSubmit: (text: string) => Promise<void> }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const [questionIndex, setQuestionIndex] = useState(0);
    const [answers, setAnswers] = useState<Record<number, number>>({});
    const { question, options } = questions[questionIndex];
    const allAnswered = questions.every((_, index) => answers[index] !== undefined);

    return (
        <form className="my-2 grid w-full gap-1 rounded-2xl border p-2.5 text-sm" style={{ background: theme.node.panel, borderColor: theme.node.stroke, "--choice-hover": theme.toolbar.itemHover, "--choice-active": theme.toolbar.activeBg, "--choice-number-bg": theme.node.text, "--choice-number-text": theme.node.panel } as CSSProperties}
            onSubmit={(event) => {
                event.preventDefault();
                if (allAnswered) void onSubmit(questions.map((group, index) => group.options[answers[index]]).join("\n"));
            }}
        >
            <div className="mb-1 flex items-start justify-between gap-2 px-2">
                <span className="min-w-0 break-words font-medium">{question}</span>
                {questions.length > 1 ? (
                    <div className="flex shrink-0 items-center gap-1 text-xs">
                        <button type="button" aria-label="上一题" disabled={questionIndex === 0} className="cursor-pointer disabled:cursor-default disabled:opacity-30" onClick={() => setQuestionIndex(questionIndex - 1)}><ChevronRight className="size-4 rotate-180" /></button>
                        <span aria-live="polite">{questionIndex + 1}/{questions.length}</span>
                        <button type="button" aria-label="下一题" disabled={questionIndex === questions.length - 1} className="cursor-pointer disabled:cursor-default disabled:opacity-30" onClick={() => setQuestionIndex(questionIndex + 1)}><ChevronRight className="size-4" /></button>
                    </div>
                ) : null}
            </div>
            {options.map((option, index) => (
                <label key={index} className="flex cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 leading-5 hover:not-has-checked:bg-[var(--choice-hover)] has-checked:bg-[var(--choice-active)] has-checked:inset-ring-1 has-checked:inset-ring-[var(--choice-number-bg)] has-focus-visible:outline">
                    <input type="radio" name="choice" className="peer sr-only" checked={answers[questionIndex] === index} onChange={() => setAnswers((previous) => ({ ...previous, [questionIndex]: index }))} />
                    <span aria-hidden="true" className="mt-0.5 grid h-4 min-w-4 shrink-0 place-items-center rounded-sm bg-[var(--choice-active)] px-0.5 text-[11px] leading-none peer-checked:bg-[var(--choice-number-bg)] peer-checked:text-[color:var(--choice-number-text)]">{index + 1}</span>
                    <span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{option}</span>
                </label>
            ))}
            <button type="submit" disabled={!allAnswered} className="mt-2! h-[26px] w-11 justify-self-end cursor-pointer rounded-lg text-xs! font-medium disabled:cursor-default disabled:opacity-40" style={{ background: theme.node.text, color: theme.node.panel }}>发送</button>
        </form>
    );
}

function AssistantMessages({ messages, nodeById, onFocusNode, onRetry, onSubmitChoice }: { messages: CanvasAssistantMessage[]; nodeById: ReadonlyMap<string, CanvasNodeData>; onFocusNode: (nodeId: string) => void; onRetry: (message: CanvasAssistantMessage) => void; onSubmitChoice?: (text: string) => Promise<void> }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const copyText = useCopyText();
    const markdownComponents = useMemo<Components>(() => ({
        ...ASSISTANT_MARKDOWN_COMPONENTS,
        code: ({ node, className, children, ...props }) => {
            const canvasNode = getAssistantCanvasNode(node, String(children), nodeById);
            if (canvasNode) {
                const { Icon, label: typeLabel } = ASSISTANT_NODE_TYPE_META[canvasNode.type];
                const hasImage = isCanvasImageNodeType(canvasNode.type) && canvasNode.metadata?.content;
                return (
                    <span className="my-1 flex w-full min-w-0 items-center rounded-lg transition-opacity hover:opacity-80" style={{ background: theme.toolbar.itemHover }}>
                        <button type="button" onClick={() => onFocusNode(canvasNode.id)} className="flex min-w-0 flex-1 items-center gap-3 px-2 py-2 text-left outline-none" title={`定位到画布节点：${canvasNode.title || typeLabel}`}>
                            <span className="grid size-10 shrink-0 place-items-center overflow-hidden rounded-md">
                                {hasImage ? <img src={canvasNode.metadata?.content} alt={canvasNode.title || typeLabel} className="size-full object-cover" /> : <Icon className="size-5 opacity-60" />}
                            </span>
                            <span className="min-w-0 flex-1 space-y-0.5">
                                <span className="block truncate text-sm font-medium leading-snug">{canvasNode.title || `${typeLabel}节点`}</span>
                                <span className="block truncate text-xs leading-snug opacity-50">{canvasNode.type === CanvasNodeType.Text ? canvasNode.metadata?.content || canvasNode.metadata?.prompt || "" : typeLabel}</span>
                            </span>
                            {canvasNode.metadata?.status && canvasNode.metadata.status !== "idle" ? <span className="size-1.5 shrink-0 rounded-full" style={{ background: ASSISTANT_NODE_STATUS_COLOR[canvasNode.metadata.status] || "transparent" }} /> : null}
                        </button>
                    </span>
                );
            }
            return <code {...props} className={className}>{children}</code>;
        },
    }), [nodeById, onFocusNode, theme]);
    let previousUserSkills: CanvasAgentSkillSelection[] = [];

    return (
        <>
            {messages.map((message) => {
                const submitChoice = message.role === "assistant" && message === messages.at(-1) && message.status === "success" ? onSubmitChoice : undefined;
                const questions = submitChoice ? message.questions : undefined;
                const running = message.status === "thinking" || message.status === "running";
                const reasoning = message.reasoning?.trim();
                const showSkills = message.skillsSelected ?? Boolean(message.skills?.length && !sameSkillSelections(message.skills, previousUserSkills));
                if (message.role === "user") previousUserSkills = message.skills || [];
                return (
                    <div key={message.id} className={cn("flex flex-col gap-2", message.role === "user" ? "items-end" : "items-start")}>
                        {running ? (
                            <div className="w-full text-sm">
                                <div role="status" className="flex items-center gap-1.5 opacity-75">
                                    <span className="inline-flex motion-safe:animate-spin" aria-hidden="true"><LoaderCircle className="size-3.5" /></span>
                                    {message.activity || "思考中…"}
                                </div>
                                {reasoning ? (
                                    <div className="relative mt-1.5 h-20 overflow-hidden leading-5 opacity-65">
                                        <div className="absolute inset-x-0 bottom-0 min-h-full whitespace-pre-wrap [overflow-wrap:anywhere]">{reasoning}</div>
                                    </div>
                                ) : null}
                            </div>
                        ) : reasoning ? (
                            <details className="group w-full text-[13px] opacity-75 motion-safe:[interpolate-size:allow-keywords] details-content:h-0 details-content:overflow-clip open:details-content:h-auto motion-safe:details-content:transition-[height,content-visibility] motion-safe:details-content:transition-discrete">
                                <summary className="group/title flex! w-fit cursor-pointer list-none items-center gap-1.5 text-sm [&::-webkit-details-marker]:hidden">
                                    <Brain className="size-3.5" /> 思考过程
                                    <ChevronRight className="size-3 opacity-0 motion-safe:transition-opacity group-hover/title:opacity-100 group-open:rotate-90 group-open:opacity-100" aria-hidden="true" />
                                </summary>
                                <div className="mt-1.5 whitespace-pre-wrap leading-5 [overflow-wrap:anywhere]">{reasoning}</div>
                            </details>
                        ) : null}
                        {message.text || questions?.length || (message.role === "user" && showSkills && message.skills?.length) ? (
                            <div
                                className={cn("max-w-[88%] whitespace-pre-wrap rounded-2xl py-2 text-sm leading-6", message.role === "user" && "px-3")}
                                style={
                                    message.role === "user"
                                        ? { background: theme.toolbar.activeBg, color: theme.toolbar.activeText }
                                        : { color: theme.node.text }
                                }
                            >
                                {message.role === "assistant" ? (
                                    <AssistantMarkdown components={markdownComponents}>{message.text}</AssistantMarkdown>
                                ) : <UserMessageContent message={message} showSkills={showSkills} />}
                                {submitChoice && questions?.length ? <AssistantChoiceCard questions={questions} onSubmit={submitChoice} /> : null}
                            </div>
                        ) : null}
                        {!running && message.text ? (
                            <div className={cn("flex gap-1", message.role === "assistant" && "-mt-3")}>
                                <Button shape="circle" size="small" style={{ borderColor: theme.node.stroke }} icon={<Copy className="size-3.5" />} onClick={() => copyText(message.text, "消息已复制")} title="复制" />
                                {message.role === "assistant" ? <Button shape="circle" size="small" style={{ borderColor: theme.node.stroke }} icon={<RotateCcw className="size-3.5" />} onClick={() => onRetry(message)} title="重试" /> : null}
                            </div>
                        ) : null}
                    </div>
                );
            })}
        </>
    );
}

function AssistantHistory({
    sessions,
    activeSession,
    checkedIds,
    onToggleChecked,
    onOpen,
    onRename,
    onDelete,
}: {
    sessions: CanvasAssistantSession[];
    activeSession: CanvasAssistantSession | null;
    checkedIds: string[];
    onToggleChecked: (id: string, checked: boolean) => void;
    onOpen: (id: string) => void;
    onRename: (id: string, title: string) => void;
    onDelete: (id: string) => void;
}) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const [editingId, setEditingId] = useState<string | null>(null);

    return (
        <div className="space-y-1">
            {sessions.map((session) => (
                <div key={session.id} className="group flex items-center gap-2 rounded-lg px-2 py-1.5 transition" style={session.id === activeSession?.id ? { background: theme.node.fill } : undefined}>
                    <input type="checkbox" className="size-4" style={{ accentColor: theme.node.text }} checked={checkedIds.includes(session.id)} onChange={(event) => onToggleChecked(session.id, event.target.checked)} />
                    <div className="min-w-0 flex-1 text-sm">
                        {editingId === session.id ? (
                            <input
                                autoFocus
                                defaultValue={session.title}
                                onBlur={(event) => {
                                    const title = event.currentTarget.value.trim();
                                    if (title && title !== session.title) onRename(session.id, title);
                                    setEditingId(null);
                                }}
                                onKeyDown={(event) => event.key === "Enter" && event.currentTarget.blur()}
                                className="block w-full rounded-sm bg-transparent outline-none"
                                style={{ color: theme.node.text, boxShadow: `inset 0 0 0 1px ${theme.node.muted}` }}
                            />
                        ) : (
                            <button type="button" className="block w-full text-left" onClick={() => onOpen(session.id)}>
                                <span className="block truncate">{session.title}</span>
                            </button>
                        )}
                        <span className="block text-xs opacity-50">{session.messages.length} 条消息</span>
                    </div>
                    <Button type="text" shape="circle" size="small" className="opacity-0 transition group-hover:opacity-100" icon={<Pencil className="size-3.5" />} onClick={() => setEditingId(session.id)} title="重命名" />
                    <Button type="text" shape="circle" size="small" className="opacity-0 transition group-hover:opacity-100" icon={<Trash2 className="size-3.5" />} onClick={() => onDelete(session.id)} title="删除" />
                </div>
            ))}
        </div>
    );
}

function UserMessageContent({ message, showSkills }: { message: CanvasAssistantMessage; showSkills: boolean }) {
    const references = useMemo(() => message.references?.map(assistantToPromptReference) || [], [message.references]);
    return <CanvasPromptChipInput value={message.text} references={references} skills={showSkills ? message.skills : undefined} onChange={ignorePromptChange} readOnly />;
}

function ignorePromptChange() {}

function sameSkillSelections(left: CanvasAgentSkillSelection[] = [], right: CanvasAgentSkillSelection[] = []) {
    return left.length === right.length && left.every((skill, index) => skill.id === right[index]?.id && skill.source === right[index]?.source);
}

function nodeToReference(node: CanvasNodeData, resource: CanvasResourceReference): CanvasAssistantReference | null {
    const content = assistantReferenceContentFromNode(node);
    return content ? { id: node.id, type: node.type, title: node.title, label: resource.label, ...content } : null;
}

function createSession(provider: "api" | "codex"): CanvasAssistantSession {
    const now = new Date().toISOString();
    return {
        id: nanoid(),
        provider,
        title: "新对话",
        messages: [],
        agentState: createCanvasAgentState(),
        protocolMessages: [],
        createdAt: now,
        updatedAt: now,
    };
}
