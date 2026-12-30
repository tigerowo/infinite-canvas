"use client";

import {
    AlertCircle,
    BookOpen,
    Brush,
    CheckSquare,
    ChevronDown,
    ChevronUp,
    ClipboardPaste,
    CloudUpload,
    Copy,
    Download,
    FolderPlus,
    History,
    ImagePlus,
    LoaderCircle,
    PanelBottom,
    PanelLeft,
    PenLine,
    Plus,
    RotateCcw,
    Sparkles,
    SlidersHorizontal,
    Trash2,
    Upload,
    WandSparkles,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent } from "react";
import { App, Button, Checkbox, Drawer, Empty, Image, Input, Modal, Segmented, Tag, Typography } from "antd";
import { imageLogStore as logStore, categoryStore, readyGenerationHistory } from "@/lib/localforage-storage";
import { saveAs } from "file-saver";

import { ImageSettingsPanel, imageFormatLabel, imageQualityLabel, imageSizeLabel, imageSizeOptions } from "@/components/image-settings-panel";
import { ModelPicker } from "@/components/model-picker";
import { PromptSelectDialog } from "@/components/prompts/prompt-select-dialog";
import { AssetPickerModal, type InsertAssetPayload } from "@/app/(user)/canvas/components/asset-picker-modal";
import { CanvasNodeMaskEditDialog, type CanvasImageMaskEditPayload } from "@/app/(user)/canvas/components/canvas-node-mask-edit-dialog";
import { canvasThemes } from "@/lib/canvas-theme";
import { IMAGE_MASK_EDIT_PROMPT_PREFIX } from "@/lib/image-reference-prompt";
import { createZip } from "@/lib/zip";
import {
    CreativeWorkflowWorkspace,
    ensureImageCategory,
    updateImageCategories,
    type SeriesResult,
    type WorkflowExternalTaskFailure,
    type WorkflowExternalTaskStart,
    type WorkflowExternalTaskSuccess,
} from "@/components/workflows/creative-workflow-workspace";
import { normalizeLocalChannels, useConfigStore, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { nanoid } from "nanoid";
import { formatBytes, formatDuration, getDataUrlByteSize, imageMime, readImageMeta } from "@/lib/image-utils";
import { ImageRequestError, batchCanvasImageTaskStatus, createCanvasImageTask, deleteCanvasImageTask, listCanvasImageTasks, requestEdit, requestGeneration, type CanvasImageTask } from "@/services/api/image";
import { comfyOutputStorageKey, getWorkflowTask, isRetryableWorkflowError, submitWorkflowTask } from "@/services/api/workflow-generation";
import { parseWorkflowRef, type WorkflowRef } from "@/lib/workflow-channel";
import { reconcileGenerationLogs, deleteImageGenerationLogs, fetchImageGenerationLogs, saveImageGenerationLogs } from "@/services/api/generation-logs";
import { deleteImagePreviews, deleteStoredImages, deleteUnusedImagePreviews, ensureImagePreview, getImageBlob, getImagePreviewRevision, maybeUploadImageToServer, imageToDataUrl, previewUrlFor, readRemoteImageFile, resolveImageUrl, subscribeImagePreviews, uploadImage, uploadRemoteImageToServer } from "@/services/image-storage";
import { useAssetStore } from "@/stores/use-asset-store";
import { useStudioInputs } from "@/hooks/use-studio-inputs";
import { useUserStore } from "@/stores/use-user-store";
import type { ReferenceImage } from "@/types/image";

type GeneratedImage = {
    id: string;
    dataUrl: string;
    storageKey?: string;
    durationMs: number;
    width: number;
    height: number;
    bytes: number;
    mimeType?: string;
};

type GenerationResult = {
    id: string;
    taskLogId?: string;
    status: "pending" | "success" | "failed";
    createdAt: number;
    prompt: string;
    model: string;
    config: GenerationLogConfig;
    references: ReferenceImage[];
    image?: GeneratedImage;
    error?: string;
    errorDetail?: string;
    durationMs?: number;
    workflowId?: string;
    workflowName?: string;
    workflowInputs?: Record<string, unknown>;
    workflowTaskId?: string;
    providerWorkflowRef?: WorkflowRef;
    task?: CanvasImageTask;
    progress?: number;
    lastPolledAt?: number;
};

type GenerationLog = {
    localOwner?: string;
    id: string;
    createdAt: number;
    title: string;
    prompt: string;
    time: string;
    model: string;
    config: GenerationLogConfig;
    references: ReferenceImage[];
    durationMs: number;
    successCount: number;
    failCount: number;
    imageCount: number;
    size: string;
    quality: string;
    status: "生成中" | "成功" | "失败";
    images: GeneratedImage[];
    thumbnails: string[];
    errors: string[];
    errorDetails?: string[];
    categoryIds: string[];
    workflowId?: string;
    workflowName?: string;
    workflowInputs?: Record<string, unknown>;
    workflowTaskId?: string;
    providerWorkflowRef?: WorkflowRef;
    task?: CanvasImageTask;
    lastPolledAt?: number;
};

type GenerationLogConfig = Pick<AiConfig, "channelMode" | "model" | "imageModel" | "activeChannelId" | "imageChannelId" | "quality" | "imageOutputFormat" | "size" | "count" | "apiMode" | "streamImages" | "streamPartialImages" | "responseFormatB64Json" | "codexCli">;
type RequestSnapshot = { text: string; requestConfig: AiConfig; displayConfig: GenerationLogConfig; references: ReferenceImage[]; workflowRef?: WorkflowRef };
type GenerationCategory = { id: string; name: string; createdAt: number };
type ResultViewMode = "all" | "category";
type WorkflowPollContext = { token: string; signal: AbortSignal };

type UpdateAiConfig = <K extends keyof AiConfig>(key: K, value: AiConfig[K]) => void;
type WorkbenchLayout = "side" | "bottom";
const LOG_STORE_KEY = "infinite-canvas:image_generation_logs";
const CATEGORY_STORE_KEY = "infinite-canvas:image_generation_categories";
const WORKBENCH_LAYOUT_KEY = "infinite-canvas:image-workbench-layout";
const RESULT_VIEW_MODE_KEY = "infinite-canvas:image-result-view-mode";
const IMAGE_TASK_POLL_INTERVAL_MS = 10000;
const WORKFLOW_BUTTON_POSITION_KEY = "infinite-canvas:workflow-button-position";
export default function ImagePage() {
    const { message, modal } = App.useApp();
    const fileInputRef = useRef<HTMLInputElement>(null);
    const config = useConfigStore((state) => state.config);
    const effectiveConfig = useEffectiveConfig();
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const addAsset = useAssetStore((state) => state.addAsset);
    const token = useUserStore((state) => state.token);
    const userId = useUserStore((state) => (state.token ? state.user?.id || "" : ""));
    const owner = token ? userId : "guest";
    const isUserReady = useUserStore((state) => state.isReady);
    const [prompt, setPrompt] = useState("");
    const [references, setReferences] = useState<ReferenceImage[]>([]);
    const [uploadingCount, setUploadingCount] = useState(0);
    const [results, setResults] = useState<GenerationResult[]>([]);
    const [logs, setLogs] = useState<GenerationLog[]>([]);
    const studio = useStudioInputs(token);
    const [committed, setCommitted] = useState(0);
    useEffect(() => studio.hold([...references], committed), [studio, committed, references]);
    const [syncingImageIds, setSyncingImageIds] = useState<string[]>([]);
    const [categories, setCategories] = useState<GenerationCategory[]>([]);
    const [resultViewMode, setResultViewModeState] = useState<ResultViewMode>("all");
    const [activeResultCategoryId, setActiveResultCategoryId] = useState<string | null>(null);
    const [workbenchLayout, setWorkbenchLayoutState] = useState<WorkbenchLayout>("side");
    const [promptDialogOpen, setPromptDialogOpen] = useState(false);
    const [promptDialogMode, setPromptDialogMode] = useState<"prompt" | "image">("prompt");
    const [assetPickerOpen, setAssetPickerOpen] = useState(false);
    const [maskEditTarget, setMaskEditTarget] = useState<{ image: GeneratedImage; model: string; channelId: string; quality: string; size: string; open: boolean } | null>(null);
    const [workflowDrawerOpen, setWorkflowDrawerOpen] = useState(false);
    const [selectedLogIds, setSelectedLogIds] = useState<string[]>([]);
    const [previewLog, setPreviewLog] = useState<GenerationLog | null>(null);
    const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
    const [now, setNow] = useState(Date.now());
    const [workflowButtonPosition, setWorkflowButtonPosition] = useState({ x: 0, y: 0 });
    const savedWorkflowButtonPositionRef = useRef<{ x: number; y: number } | null>(null);
    const workflowButtonRef = useRef<HTMLButtonElement>(null);
    const workflowButtonDragRef = useRef<{ pointerId: number; startX: number; startY: number; originX: number; originY: number; moved: boolean } | null>(null);
    const accountHistorySyncEnabledRef = useRef(false);
    const historySessionRef = useRef<string | null>(null);
    const deletedCategoryIdsRef = useRef(new Set<string>());
    const deletedLogIdsRef = useRef(new Set<string>());
    const seriesResultRef = useRef<((log: SeriesResult) => void) | null>(null);
    const saveLogChainRef = useRef<Promise<void>>(Promise.resolve());
    const pollingLogIdsRef = useRef(new Set<string>());
    const pollContextRef = useRef<WorkflowPollContext | null>(null);
    const logsRef = useRef<GenerationLog[]>([]);
    const effectiveConfigRef = useRef(effectiveConfig);

    const model = effectiveConfig.imageModel || effectiveConfig.model;
    const canGenerate = Boolean(prompt.trim() || config.imageWorkflowRef);
    const generationCount = Math.max(1, Math.min(10, Number(config.count) || 1));
    const pendingCount = results.filter((item) => item.status === "pending").length;
    const pendingLogCount = pendingImageLogs(logs).length;
    const usesBackendImageTasks = (value: AiConfig) => value.channelMode === "remote" || (value.channelMode === "local" && Boolean(token));
    const imageTaskConfig = () => effectiveConfigRef.current;

    const restorePendingLogResults = (sourceLogs: GenerationLog[]) => {
        const index = historyIndex.get(sourceLogs);
        const pendingLogs = pendingImageLogs(sourceLogs);
        if (!pendingLogs.length && !(index?.finished.length ?? sourceLogs.some((log) => log.status !== "生成中"))) return;
        setResults((value) => {
            const finishedKeys = value.some((item) => item.status === "pending")
                ? index?.finishedKeys ?? new Set(sourceLogs.flatMap((l) => l.status === "生成中" ? [] : imageLogIdentityKeys(l))) : null;
            const active = finishedKeys ? value.filter((item) => item.status !== "pending" || !imageResultIdentityKeys(item).some((key) => finishedKeys.has(key))) : value;
            if (pendingLogs.length) return mergePendingLogResults(active, pendingLogs);
            return active.length === value.length ? value : active;
        });
    };

    const pollPendingLogsOnce = (sourceLogs: GenerationLog[], context: WorkflowPollContext) => {
        const pendingLogs = pendingImageLogs(sourceLogs).filter((l) => !pollingLogIdsRef.current.has(l.id));
        if (!pendingLogs.length) return;
        void pollImageTaskLogsOnce(pendingLogs, context);
    };

    useEffect(() => {
        try {
            const storedLayout = window.localStorage?.getItem(WORKBENCH_LAYOUT_KEY);
            if (storedLayout === "side" || storedLayout === "bottom") setWorkbenchLayoutState(storedLayout);
            const storedViewMode = window.localStorage?.getItem(RESULT_VIEW_MODE_KEY);
            if (storedViewMode === "all" || storedViewMode === "category") setResultViewModeState(storedViewMode);
            const storedButtonPosition = JSON.parse(window.localStorage?.getItem(WORKFLOW_BUTTON_POSITION_KEY) || "null") as { x?: number; y?: number } | null;
            if (typeof storedButtonPosition?.x === "number" && typeof storedButtonPosition?.y === "number") {
                savedWorkflowButtonPositionRef.current = { x: storedButtonPosition.x, y: storedButtonPosition.y };
            }
        } catch {
            // Local storage can be unavailable in restricted browser contexts.
        }

        const handleResize = () => {
            setWorkflowButtonPosition(clampWorkflowButtonPosition(savedWorkflowButtonPositionRef.current ?? defaultWorkflowButtonPosition()));
        };
        handleResize();
        window.addEventListener("resize", handleResize);
        return () => window.removeEventListener("resize", handleResize);
    }, []);

    useEffect(() => {
        logsRef.current = logs;
    }, [logs]);

    useEffect(() => {
        if (token) accountHistorySyncEnabledRef.current = true;
    }, [token]);

    useEffect(() => {
        effectiveConfigRef.current = effectiveConfig;
    }, [effectiveConfig]);

    useEffect(() => {
        const controller = new AbortController();
        pollContextRef.current = { token: token || "", signal: controller.signal };
        return () => controller.abort();
    }, [token, userId]);

    useEffect(() => {
        restorePendingLogResults(logs);
    }, [logs]);

    useEffect(() => {
        if (!isUserReady) return;
        const nextSession = `${token}:${userId}`;
        if (historySessionRef.current !== null && historySessionRef.current !== nextSession) {
            logsRef.current = [];
            deletedLogIdsRef.current = new Set();
            deletedCategoryIdsRef.current = new Set();
            setPrompt(""); setReferences([]); setMaskEditTarget(null); setResults([]);
            setLogs([]); setCategories([]); setPreviewLog(null); setSelectedLogIds([]);
            setActiveResultCategoryId(null); setDeleteConfirmOpen(false);
        }
        historySessionRef.current = nextSession;
        if (token) {
            void loadAccountImageHistory().then((items) => syncBackendImageTasks(items));
            return;
        }
        void refreshCategories();
        void refreshLogs().then((items) => syncBackendImageTasks(items));
    }, [isUserReady, token, userId]);

    useEffect(() => {
        if (!pendingCount && !pendingLogCount) return;
        const timer = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(timer);
    }, [pendingCount, pendingLogCount]);

    useEffect(() => {
        const context = pollContextRef.current;
        if (!pendingLogCount || !context?.token) return;
        pollPendingLogsOnce(logsRef.current, context);
        const timer = window.setInterval(() => pollPendingLogsOnce(logsRef.current, context), IMAGE_TASK_POLL_INTERVAL_MS);
        return () => window.clearInterval(timer);
    }, [pendingLogCount, token, userId]);

    const setWorkbenchLayout = (layout: WorkbenchLayout) => {
        setWorkbenchLayoutState(layout);
        try {
            window.localStorage?.setItem(WORKBENCH_LAYOUT_KEY, layout);
        } catch {
            // Keep the in-memory layout even when persistence is unavailable.
        }
    };

    const setResultViewMode = (mode: ResultViewMode) => {
        setResultViewModeState(mode);
        try {
            window.localStorage?.setItem(RESULT_VIEW_MODE_KEY, mode);
        } catch {
            // Keep current view in memory if persistence is blocked.
        }
    };

    const persistWorkflowButtonPosition = (position: { x: number; y: number }) => {
        const nextPosition = clampWorkflowButtonPosition(position);
        savedWorkflowButtonPositionRef.current = nextPosition;
        setWorkflowButtonPosition(nextPosition);
        try {
            window.localStorage?.setItem(WORKFLOW_BUTTON_POSITION_KEY, JSON.stringify(nextPosition));
        } catch {
            // Keep the drag position in memory when localStorage is unavailable.
        }
    };

    const handleWorkflowButtonPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        const origin = workflowButtonPosition.x || workflowButtonPosition.y ? workflowButtonPosition : defaultWorkflowButtonPosition();
        workflowButtonDragRef.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, originX: origin.x, originY: origin.y, moved: false };
    };

    const handleWorkflowButtonPointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
        const drag = workflowButtonDragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        const dx = event.clientX - drag.startX;
        const dy = event.clientY - drag.startY;
        if (!drag.moved && Math.abs(dx) <= 4 && Math.abs(dy) <= 4) return;
        drag.moved = true;
        
        // 直接更新 DOM 样式，免去顶层 React State 的庞大整页重绘 Layout 卡顿！
        const nextPos = clampWorkflowButtonPosition({ x: drag.originX + dx, y: drag.originY + dy });
        if (workflowButtonRef.current) {
            workflowButtonRef.current.style.left = `${nextPos.x}px`;
            workflowButtonRef.current.style.top = `${nextPos.y}px`;
        }
    };

    const handleWorkflowButtonPointerUp = (event: ReactPointerEvent<HTMLButtonElement>) => {
        const drag = workflowButtonDragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        event.currentTarget.releasePointerCapture(event.pointerId);
        if (!drag.moved) return;
        const dx = event.clientX - drag.startX;
        const dy = event.clientY - drag.startY;
        persistWorkflowButtonPosition({ x: drag.originX + dx, y: drag.originY + dy });
    };

    const addReferences = async (files: FileList | "clipboard" | null) => {
        const epoch = studio.epoch, clipboard = files === "clipboard";
        let hideLoading: (() => void) | undefined;
        try {
            const images = clipboard
                ? await Promise.all((await navigator.clipboard.read()).flatMap(item => item.types.filter(type => type.startsWith("image/")).map(type => item.getType(type))))
                : Array.from(files || []).filter(file => file.type.startsWith("image/"));
            if (epoch !== studio.epoch) return;
            if (!images.length) {
                if (clipboard) message.error("剪切板里没有可读取的图片");
                return;
            }
            setUploadingCount(images.length);
            hideLoading = message.loading(clipboard ? "正在上传并读取参考图..." : "正在上传参考图...", 0);
            const [next] = await studio.all(images.map(async (file, i) => {
                const name = !clipboard && file instanceof File ? file.name : `clipboard-${i + 1}.png`;
                return { ...await studio.image(file, name), source: clipboard ? "clipboard" as const : "upload" as const, temporary: true };
            }));
            if (!studio.commit(epoch, setCommitted, ...next)) return;
            setReferences(value => [...value, ...next]);
            message.success(clipboard ? `已成功上传并读取 ${next.length} 张参考图` : "参考图上传成功");
        } catch (error) {
            message.error(clipboard ? "剪切板里没有可读取的图片" : error instanceof Error ? `上传参考图失败：${error.message}` : "上传参考图失败");
        } finally {
            if (hideLoading) {
                hideLoading();
                setUploadingCount(0);
            }
        }
    };

    const removeReference = async (id: string) => {
        const reference = references.find((item) => item.id === id);
        setReferences((value) => value.filter((ref) => ref.id !== id));
        const used = (entry: GenerationLog | GenerationResult) => entry.references.some(item => item.storageKey === reference?.storageKey);
        if (!reference?.storageKey || !isDisposableReferenceFile(reference) || logs.some(used) || results.some(used)) {
            message.success("已从工作台移除参考图");
            return;
        }
        await studio.removeFile(reference.storageKey)?.catch(error => message.error(error instanceof Error ? error.message : "参考图文件删除失败"));
    };

    const pastePromptFromClipboard = async () => {
        try {
            const text = (await navigator.clipboard.readText()).trim();
            if (!text) {
                message.error("剪切板里没有可读取的文本");
                return;
            }
            setPrompt(text);
            message.success("已读取剪切板文本");
        } catch {
            message.error("剪切板里没有可读取的文本");
        }
    };

    const clearPrompt = () => {
        setPrompt("");
    };

    const generate = async () => {
        const snapshot = buildRequestSnapshot();
        if (!snapshot) return;
        setPrompt("");
        await submitGenerationBatch(snapshot);
    };

    const retryLog = async (log: GenerationLog) => {
        const retryChannelId = imageTaskChannelId(log.task);
        const snapshot = buildRequestSnapshot({ promptText: log.prompt, referenceItems: log.references, taskCount: Number(log.config.count) || 1, configOverride: { ...log.config, ...(retryChannelId ? { imageChannelId: retryChannelId, activeChannelId: retryChannelId } : {}) }, workflowRef: log.providerWorkflowRef || null });
        if (!snapshot) return;
        await submitGenerationBatch(snapshot);
    };

    const openMaskEdit = (log: GenerationLog, image: GeneratedImage) => {
        const nextModel = log.config.imageModel || log.model || model;
        setMaskEditTarget({
            image,
            model: nextModel,
            channelId: resolveImageChannelId(effectiveConfig, nextModel, imageTaskChannelId(log.task), log.config.imageChannelId, log.config.activeChannelId),
            quality: log.config.quality || "auto",
            size: log.config.size || "auto",
            open: true,
        });
    };

    const submitMaskEdit = async (payload: CanvasImageMaskEditPayload) => {
        const target = maskEditTarget;
        if (!target) return;
        const epoch = studio.epoch;
        try {
            const snapshot = buildRequestSnapshot({
                promptText: `${IMAGE_MASK_EDIT_PROMPT_PREFIX}${payload.prompt.trim()}`,
                taskCount: 1,
                configOverride: {
                    imageModel: payload.model || target.model,
                    imageChannelId: payload.channelId || target.channelId,
                    quality: target.quality,
                    size: target.size,
                },
                workflowRef: null,
            });
            if (!snapshot) return;
            setMaskEditTarget((value) => value ? { ...value, open: false } : value);
            const markedReference = { ...await studio.image(payload.markedDataUrl, "mask-edit.png"), temporary: true };
            if (!studio.commit(epoch, setCommitted, markedReference)) return;
            await submitGenerationBatch({ ...snapshot, references: [markedReference] });
        } catch (error) {
            message.error(error instanceof Error ? error.message : "局部重绘失败");
        }
    };

    const submitPersistentGenerationBatch = async (snapshot: RequestSnapshot) => {
        const workflowToken = snapshot.workflowRef ? useUserStore.getState().token : "";
        const active = () => !snapshot.workflowRef || useUserStore.getState().token === workflowToken;
        setPreviewLog(null);
        const taskCount = Math.max(1, Number(snapshot.displayConfig.count) || 1);
        const pendingLogs = Array.from({ length: taskCount }, (_, index) => {
            const id = nanoid();
            const clientTaskId = `client_image_task_${id}`;
            const task: CanvasImageTask = { id: clientTaskId, status: "queued", progress: 0, createdAt: Date.now().toString(), created_at: Date.now().toString() };
            return buildLog({
                id,
                prompt: snapshot.text,
                model: snapshot.displayConfig.imageModel || snapshot.displayConfig.model,
                config: { ...snapshot.displayConfig, count: "1" },
                references: snapshot.references,
                durationMs: 0,
                successCount: 0,
                failCount: 0,
                status: "生成中",
                images: [],
                errors: [],
                errorDetails: [],
                categoryIds: activeResultCategoryId ? [activeResultCategoryId] : [],
                providerWorkflowRef: snapshot.workflowRef,
                task,
                lastPolledAt: Date.now(),
            });
        });
        setResults((value) => mergePendingLogResults(value, pendingLogs));
        setNow(Date.now());

        const settled = await Promise.allSettled(pendingLogs.map((log, index) => createPersistentImageTask(log, snapshot, index, taskCount, workflowToken)));
        if (!active() || token !== useUserStore.getState().token) return;
        const createdCount = settled.filter((item) => item.status === "fulfilled").length;
        if (createdCount) message.success(`已创建 ${createdCount} 个图片任务`);
        if (createdCount < pendingLogs.length) message.warning(`${pendingLogs.length - createdCount} 个图片任务创建失败`);
    };

    const createPersistentImageTask = async (pendingLog: GenerationLog, snapshot: RequestSnapshot, index: number, taskCount: number, workflowToken: string) => {
        const active = () => !snapshot.workflowRef || useUserStore.getState().token === workflowToken;
        const abort = new AbortController();
        const stop = useUserStore.subscribe((s) => { if (s.token !== token) abort.abort(); });
        try {
            let task: CanvasImageTask;
            if (snapshot.workflowRef) {
                if (!workflowToken) throw new Error("工作流生成需要先登录");
                const referenceImages = await Promise.all(snapshot.references.map(imageToDataUrl));
                if (!active()) throw new Error("登录状态已变化");
                const created = await submitWorkflowTask(workflowToken, {
                    ref: snapshot.workflowRef,
                    expectedCapability: "image",
                    prompt: snapshot.text,
                    systemPrompt: snapshot.requestConfig.systemPrompt,
                    referenceImages,
                    size: snapshot.requestConfig.size,
                    quality: snapshot.requestConfig.quality,
                    count: 1,
                    source: "image-workbench",
                    sourceId: pendingLog.id,
                    clientTaskId: imageLogTaskId(pendingLog),
                });
                task = { id: created.id, status: created.status, progress: created.progress, source: "workflow", source_id: pendingLog.id };
            } else {
                task = await createCanvasImageTask(
                    { ...snapshot.requestConfig, seedIndex: index, seedCount: taskCount, count: "1" } as AiConfig & { seedIndex?: number; seedCount?: number },
                    snapshot.text,
                    snapshot.references,
                    { source: "image-workbench", sourceId: pendingLog.id, clientTaskId: imageLogTaskId(pendingLog), signal: abort.signal },
                );
            }
            const nextLog = { ...pendingLog, task, lastPolledAt: Date.now() };
            await saveLog(nextLog);
            if (!active() || token !== useUserStore.getState().token) return nextLog;
            setResults((value) => updateResultByLogId(value, pendingLog.id, { taskLogId: nextLog.id, task, progress: task.progress, lastPolledAt: nextLog.lastPolledAt }));
            return nextLog;
        } catch (error) {
            if (!active() || abort.signal.aborted) throw error;
            const nextLog = { ...pendingLog, status: "失败" as const, durationMs: Date.now() - pendingLog.createdAt, failCount: 1, errors: [errorMessage(error)], errorDetails: [errorDetail(error)], lastPolledAt: Date.now() };
            await saveLog(nextLog);
            if (token !== useUserStore.getState().token) throw error;
            setResults((value) => updateResultByLogId(value, pendingLog.id, { status: "failed", error: nextLog.errors[0], errorDetail: nextLog.errorDetails?.[0], durationMs: nextLog.durationMs, lastPolledAt: nextLog.lastPolledAt }));
            throw error;
        } finally {
            stop();
        }
    };
    const submitGenerationBatch = async (snapshot: RequestSnapshot) => {
        const release = studio.hold([...snapshot.references]);
        if (snapshot.workflowRef || usesBackendImageTasks(snapshot.requestConfig)) return submitPersistentGenerationBatch(snapshot).finally(release);
        setPreviewLog(null);
        const taskCount = Math.max(1, Number(snapshot.displayConfig.count) || 1);
        const taskIds = Array.from({ length: taskCount }, () => nanoid());
        const pendingTasks = taskIds.map((id) => createPendingResult(id, snapshot));
        setResults((value) => [...pendingTasks, ...value]);
        setNow(Date.now());

        const tasks = taskIds.map(async (id, index) => {
            const taskStartedAt = performance.now();
            try {
                const image = await runGenerationTask(id, {
                    ...snapshot,
                    requestConfig: {
                        ...snapshot.requestConfig,
                        seedIndex: index,
                        seedCount: taskCount,
                    } as any,
                });

                if (!image) {
                    throw new Error("接口没有返回图片");
                }

                const durableImage = {
                    ...image,
                    storageKey: image.storageKey || "",
                };
                
                // 更新结果状态
                setResults((value) => updateResult(value, id, { image: durableImage }));
                
                // 立即保存单张成功日志
                await saveLog(
                    buildLog({
                        prompt: snapshot.text,
                        model: snapshot.displayConfig.imageModel || snapshot.displayConfig.model,
                        config: { ...snapshot.displayConfig, count: "1" },
                        references: snapshot.references,
                        durationMs: performance.now() - taskStartedAt,
                        successCount: 1,
                        failCount: 0,
                        status: "成功",
                        images: [durableImage],
                        errors: [],
                        errorDetails: [],
                        categoryIds: activeResultCategoryId ? [activeResultCategoryId] : [],
                    }),
                );
                if (token === useUserStore.getState().token) message.success("图片已生成");
            } catch (err) {
                const errMsg = errorMessage(err);
                const errDetail = errorDetail(err);
                
                // 立即保存单张失败日志
                await saveLog(
                    buildLog({
                        prompt: snapshot.text,
                        model: snapshot.displayConfig.imageModel || snapshot.displayConfig.model,
                        config: { ...snapshot.displayConfig, count: "1" },
                        references: snapshot.references,
                        durationMs: performance.now() - taskStartedAt,
                        successCount: 0,
                        failCount: 1,
                        status: "失败",
                        images: [],
                        errors: [errMsg],
                        errorDetails: [errDetail],
                        categoryIds: activeResultCategoryId ? [activeResultCategoryId] : [],
                    }),
                );
                if (token === useUserStore.getState().token) message.error(errMsg || "生成失败");
            } finally {
                // 任务完成，从进行中状态移除
                setResults((value) => value.filter((item) => item.id !== id));
            }
        });

        await Promise.allSettled(tasks).finally(release);
    };

    const downloadImage = async (image: GeneratedImage, index: number) => {
        try {
            const dataUrl = await imageToDataUrl(image);
            const response = await fetch(dataUrl || image.dataUrl);
            const file = await readRemoteImageFile(response, "image-" + (index + 1), image.mimeType);
            saveAs(file, file.name);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "图片下载失败");
        }
    };

    const addResultToReferences = async (image: GeneratedImage, index: number) => {
        const epoch = studio.epoch;
        try {
            const name = `result-${index + 1}.png`;
            const ref = image.storageKey
                ? { id: nanoid(), name, type: image.mimeType || "image/png", dataUrl: await resolveImageUrl(image.storageKey, image.dataUrl) || image.dataUrl, storageKey: image.storageKey }
                : await studio.image(await imageToDataUrl(image) || image.dataUrl, name);
            if (image.storageKey ? epoch !== studio.epoch : !studio.commit(epoch, setCommitted, ref)) return;
            setReferences(value => [...value, { ...ref, source: "result", temporary: false }]);
            message.success("已加入参考图");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "加入参考图失败");
        }
    };

    const saveResultToAssets = async (image: GeneratedImage, index: number) => {
        let stored = image.storageKey
            ? {
                  url: await resolveImageUrl(image.storageKey, image.dataUrl),
                  storageKey: image.storageKey,
                  width: image.width,
                  height: image.height,
                  bytes: image.bytes,
                  mimeType: image.mimeType || imageMime(image.dataUrl),
              }
            : await uploadImage(await imageToDataUrl(image));
        if (image.storageKey?.startsWith("image:inline:")) {
            const blob = await getImageBlob(image.storageKey);
            if (blob) stored = await maybeUploadImageToServer(blob) ?? stored;
        }
        addAsset({
            kind: "image",
            title: `生成结果 ${index + 1}`,
            coverUrl: stored.url,
            tags: [],
            source: "生图工作台",
            data: { dataUrl: stored.url, storageKey: stored.storageKey, width: stored.width, height: stored.height, bytes: stored.bytes, mimeType: stored.mimeType },
            metadata: { source: "image-page", prompt },
        });
        message.success("已加入我的素材");
    };

    const syncImage = async (image: GeneratedImage, index: number) => {
        if (image.storageKey?.startsWith("server:") || syncingImageIds.includes(image.id)) return null;
        setSyncingImageIds((ids) => Array.from(new Set([...ids, image.id])));
        const hideLoading = message.loading("正在同步图片到云端存储...", 0);
        try {
            const uploaded = await uploadRemoteImageToServer(image.dataUrl, "image-" + (index + 1), image.mimeType, token);
            if (token !== useUserStore.getState().token) return null;
            message.success("图片已同步到云端存储");
            return { ...image, dataUrl: uploaded.url, storageKey: uploaded.storageKey, width: uploaded.width || image.width, height: uploaded.height || image.height, bytes: uploaded.bytes || image.bytes, mimeType: uploaded.mimeType || image.mimeType };
        } catch (error) {
            if (token !== useUserStore.getState().token) return null;
            const errorMessage = error instanceof Error ? error.message : "";
            if (errorMessage.includes("服务端对象存储未启用") || errorMessage.includes("用户对象存储配置不完整")) {
                message.error("未添加云存储");
            } else {
                message.error(errorMessage || "图片同步失败");
            }
            return null;
        } finally {
            hideLoading();
            setSyncingImageIds((ids) => ids.filter((id) => id !== image.id));
        }
    };

    const syncResultImage = async (resultId: string, image: GeneratedImage, index: number) => {
        const synced = await syncImage(image, index);
        if (!synced) return;
        setResults((value) => updateResult(value, resultId, { image: synced }));
    };

    const queueLogWrite = (write: () => Promise<void>) => {
        saveLogChainRef.current = saveLogChainRef.current.catch(() => undefined).then(write);
        return saveLogChainRef.current;
    };

    const syncLogImage = async (log: GenerationLog, image: GeneratedImage, index: number) => {
        const synced = await syncImage(image, index);
        if (!synced || token !== useUserStore.getState().token || !owner) return;
        await queueLogWrite(async () => {
            if (token !== useUserStore.getState().token) return;
            const latest = logsRef.current.find((item) => item.id === log.id);
            if (!latest) return;
            const nextLog = { ...latest, localOwner: owner, images: latest.images.map((item) => item.id === image.id ? synced : item) };
            logsRef.current = logsRef.current.map((item) => (item.id === log.id ? nextLog : item));
            setLogs((prev) => prev.map((item) => (item.id === log.id ? { ...item, images: nextLog.images } : item)));
            setPreviewLog((prev) => (prev?.id === log.id ? { ...prev, images: nextLog.images } : prev));
            await logStore.setItem(log.id, serializeLog(nextLog));
            await persistImageHistory([nextLog], categories);
        });
    };

    const insertPickedAsset = async (payload: InsertAssetPayload) => {
        const epoch = studio.epoch;
        if (payload.kind === "text") {
            setPrompt(payload.content);
        } else if (payload.kind === "image") {
            if (payload.storageKey || payload.source === "asset" || payload.source === "library") {
                const dataUrl = await resolveImageUrl(payload.storageKey, payload.dataUrl);
                if (epoch !== studio.epoch) return;
                if (!dataUrl) return void message.error("引入素材失败：图片数据为空");
                const reference = {
                    id: nanoid(), name: payload.title, type: payload.mimeType || "image/png", dataUrl,
                    storageKey: payload.storageKey, source: payload.source === "library" ? "library" : "asset", assetId: payload.assetId, temporary: false,
                };
                setReferences(value => [...value, reference]);
            } else {
                const stored = await studio.image(payload.dataUrl, payload.title);
                if (!studio.commit(epoch, setCommitted, stored)) return;
                setReferences(value => [...value, { ...stored, source: "upload", temporary: true }]);
            }
        } else {
            message.warning("视频素材不能作为生图参考图");
        }
        setAssetPickerOpen(false);
    };

    const createSession = () => {
        studio.epoch++;
        setPrompt("");
        setReferences([]);
        setResults((value) => value.filter((item) => item.status === "pending"));
        setSelectedLogIds([]);
        setPreviewLog(null);
    };

    const deleteBackendImageTasks = async (items: GenerationLog[]) => {
        if (!token) return;
        const tasks = Array.from(
            new Map(
                items.flatMap((item) => {
                    const taskId = item.task?.parent_task_id || item.task?.id;
                    return item.task && taskId
                        ? [[taskId, { ...item.task, id: taskId }] as const]
                        : [];
                }),
            ).values(),
        );
        await Promise.all(tasks.map((task) => deleteCanvasImageTask(imageTaskConfig(), task).catch(() => undefined)));
    };

    const deleteStoredLogs = async (items: GenerationLog[]) => {
        const deleted = deletedLogIdsRef.current;
        const ids = Array.from(new Set(items.flatMap((item) => [item.id, item.task?.id].filter((id): id is string => Boolean(id)))));
        if (!ids.length) return;
        ids.forEach((id) => deleted.add(id));
        const nextLogs = logsRef.current.filter((log) => !deleted.has(log.id));
        const imageKeys = disposableLogStorageKeys(items, nextLogs).filter(key => !studio.has(key));
        const previewKeys = items.flatMap((log) => log.images.map((image) => `image-result:${image.id}`));
        logsRef.current = nextLogs;
        setLogs((prev) => prev.filter((log) => !deleted.has(log.id)));
        try {
            await queueLogWrite(async () => {
                if (token) await studio.remove(inputs => deleteImageGenerationLogs(token, ids, inputs));
                await Promise.all(items.map((log) => logStore.removeItem(log.id)));
            });
        } catch {
            ids.forEach((id) => deleted.delete(id));
            if (token === useUserStore.getState().token) {
                message.error("删除生成记录失败");
                await refreshLogs();
            }
            return;
        }
        if (token !== useUserStore.getState().token) return;
        await Promise.all([deleteBackendImageTasks(items), deleteStoredImages(imageKeys, token), deleteImagePreviews(previewKeys)]);
        if (token === useUserStore.getState().token) setReferences((value) => value.filter((item) => !item.storageKey || !imageKeys.includes(item.storageKey)));
    };

    const deleteSelectedLogs = () => {
        if (token !== useUserStore.getState().token) return;
        const selected = new Set(selectedLogIds);
        void deleteStoredLogs(logsRef.current.filter((log) => selected.has(log.id)));
        if (previewLog && selectedLogIds.includes(previewLog.id)) {
            setPreviewLog(null);
            setResults((value) => value.filter((item) => item.status === "pending"));
        }
        setSelectedLogIds([]);
        setDeleteConfirmOpen(false);
    };

    const deleteLog = (log: GenerationLog) => {
        modal.confirm({
            title: "删除生成结果",
            content: "确定删除这条生成结果吗？",
            okText: "删除",
            cancelText: "取消",
            okButtonProps: { danger: true },
            onOk: async () => {
                if (token !== useUserStore.getState().token) return;
                await deleteStoredLogs([log]);
                if (token !== useUserStore.getState().token) return;
                setSelectedLogIds((value) => value.filter((id) => id !== log.id));
                if (previewLog?.id === log.id) setPreviewLog(null);
            },
        });
    };

    const persistLogImages = async (log: GenerationLog): Promise<GenerationLog> => {
        if (!hasInlineImageData(log)) return log;
        const images = await Promise.all(log.images.map(async image => {
            if (image.storageKey || !/^data:/i.test(image.dataUrl)) return image;
            const stored = await uploadImage(image.dataUrl, { localOnly: true }).catch(() => null);
            if (!stored) return image;
            return { ...image, dataUrl: stored.url, storageKey: stored.storageKey, width: stored.width || image.width, height: stored.height || image.height, bytes: stored.bytes || image.bytes, mimeType: stored.mimeType || image.mimeType };
        }));
        return { ...log, images };
    };

    const saveLog = async (log: GenerationLog, active: () => boolean = () => true) => {
        if (!active()) return;
        const deletedLogs = deletedLogIdsRef.current, deletedCategories = deletedCategoryIdsRef.current;
        let logOwner = owner || (useUserStore.getState().token === token ? useUserStore.getState().user?.id || "" : "");
        if (token && !logOwner && useUserStore.getState().token === token) {
            await useUserStore.getState().hydrateUser();
            logOwner = useUserStore.getState().token === token ? useUserStore.getState().user?.id || "" : "";
        }
        if (!active()) return;
        const persistedLog = { ...(await persistLogImages(log)), localOwner: logOwner };
        if (!active()) return;
        await queueLogWrite(async () => {
            if (!active() || deletedLogs.has(log.id)) return;
            const same = token === useUserStore.getState().token;
            const base = same ? logsRef.current : [];
            const pos = base.findIndex((item) => item.id === persistedLog.id);
            const latest = base[pos];
            const latestCategoryIds = latest?.categoryIds ?? persistedLog.categoryIds;
            persistedLog.categoryIds = latestCategoryIds.filter((id) => !deletedCategories.has(id));
            if (logOwner) {
                const keys = new Set(imageLogIdentityKeys(persistedLog));
                const index = historyIndex.get(base);
                const previous = latest ? imageLogIdentityKeys(latest) : [];
                const fast = index && latest?.status === "生成中" && persistedLog.status === "生成中" &&
                    latest.createdAt === persistedLog.createdAt && keys.size === previous.length && previous.every((k) => keys.has(k));
                const dupes = fast ? [] : base.filter((item) => item.id !== persistedLog.id && imageLogIdentityKeys(item).some((k) => keys.has(k)));
                if (same) {
                    if (persistedLog.status !== "生成中" && persistedLog.workflowId) seriesResultRef.current?.(persistedLog);
                    const merge = (rows: GenerationLog[]) => dedupeGenerationLogs([persistedLog, ...rows.filter((r) => r.id !== persistedLog.id)]);
                    const next = fast ? base.slice() : merge(base);
                    if (fast) {
                        let first = pos;
                        while (first > 0 && base[first - 1].createdAt === persistedLog.createdAt) first--;
                        next.copyWithin(first + 1, first, pos);
                        next[first] = persistedLog;
                        if (first === pos || base.slice(first, pos).every((l) => l.status === "生成中")) historyIndex.set(next, index);
                    }
                    logsRef.current = next;
                    setLogs((prev) => prev === base ? next : merge(prev));
                }
                await Promise.all([logStore.setItem(persistedLog.id, serializeLog(persistedLog)), ...dupes.map((item) => logStore.removeItem(item.id))]);
                if (!active() || deletedLogs.has(log.id)) return;
            }
            if (hasInlineImageData(persistedLog)) {
                if (token === useUserStore.getState().token) message.error("图片未转存，请先下载原图");
            } else {
                await persistImageHistory([persistedLog], categories);
            }
        });
    };

    const refreshLogs = async () => {
        const nextLogs = (await readStoredLogs()).filter((log) => !deletedLogIdsRef.current.has(log.id));
        if (token !== useUserStore.getState().token) return nextLogs;
        const merged = logsRef.current.length ? dedupeGenerationLogs([...logsRef.current, ...nextLogs]) : nextLogs;
        logsRef.current = merged;
        setLogs(merged);
        return merged;
    };
    const refreshCategories = async () => {
        const nextCategories = await readStoredCategories();
        if (token === useUserStore.getState().token) setCategories(nextCategories);
    };

    const loadAccountImageHistory = async () => {
        try {
            accountHistorySyncEnabledRef.current = true;
            const remoteLogs = await fetchImageGenerationLogs<GenerationLog>(token);
            if (token !== useUserStore.getState().token) return;
            const localLogs = await readStoredLogs();
            if (token !== useUserStore.getState().token) return;
            const mergedLogs = await reconcileGenerationLogs(token, "images", remoteLogs, localLogs, mergeGenerationLogs, serializeLog);
            if (token !== useUserStore.getState().token) return;
            const deleted = deletedLogIdsRef.current;
            const categorized = await updateImageCategories(owner, (items) =>
                withWorkflowLogCategories(mergedLogs.filter((log) => !deleted.has(log.id)), items));
            if (token !== useUserStore.getState().token) return;
            setCategories(categorized.categories);
            await replaceStoredImageHistory(categorized.logs, deleted, localLogs);
            if (token !== useUserStore.getState().token) return;
            const finalLogs = dedupeGenerationLogs([...logsRef.current, ...categorized.logs].filter((log) => !deleted.has(log.id)));
            logsRef.current = finalLogs;
            setLogs(finalLogs);
            return finalLogs;
        } catch {
            if (token === useUserStore.getState().token) { void refreshCategories(); return refreshLogs(); }
        }
    };

    const persistImageHistory = async (nextLogs: GenerationLog[], _nextCategories: GenerationCategory[]) => {
        if (!token || !accountHistorySyncEnabledRef.current) return;
        await saveImageGenerationLogs(token, nextLogs.map(serializeLog)).catch(() => undefined);
    };

    const syncBackendImageTasks = async (baseLogs?: GenerationLog[]) => {
        const currentConfig = imageTaskConfig();
        if (!token || token !== useUserStore.getState().token) return baseLogs || logsRef.current;
        try {
            const tasks = await listCanvasImageTasks(currentConfig, ["image-workbench", "workflow"]);
            if (token !== useUserStore.getState().token || !tasks.length) return baseLogs || logsRef.current;
            const finishedIds = new Set(logsRef.current.filter((log) => log.status !== "生成中").flatMap(imageLogIdentityKeys));
            deletedLogIdsRef.current.forEach((id) => finishedIds.add(id));
            const recoverableTasks = tasks.filter((task) => isRecoverableImageTask(task) && !imageTaskIdentityKeys(task).some((key) => finishedIds.has(key)));
            if (!recoverableTasks.length) return logsRef.current;
            const mergedLogs = mergeBackendImageTasks(logsRef.current, recoverableTasks, currentConfig);
            const taskIds = new Set(recoverableTasks.flatMap(imageTaskIdentityKeys));
            const recoveredLogs = mergedLogs.filter((log) => imageLogIdentityKeys(log).some((key) => taskIds.has(key)));
            logsRef.current = mergedLogs;
            setLogs(mergedLogs);
            setResults((value) => mergePendingLogResults(value, recoveredLogs));
            await Promise.all(recoveredLogs.map((log) => logStore.setItem(log.id, serializeLog(log))));
            return mergedLogs;
        } catch {
            return baseLogs || logsRef.current;
        }
    };

    const pollImageTaskLogsOnce = async (pendingLogs: GenerationLog[], context: WorkflowPollContext) => {
        const active = () => !context.signal.aborted && useUserStore.getState().token === context.token;
        const ids = pendingLogs.map(imageLogTaskId).filter(Boolean);
        if (!ids.length) return;
        pendingLogs.forEach((log) => pollingLogIdsRef.current.add(log.id));
        try {
            const normalLogs = pendingLogs.filter((log) => !log.providerWorkflowRef);
            const normalTasks = normalLogs.length ? await batchCanvasImageTaskStatus(imageTaskConfig(), normalLogs.map(imageLogTaskId)) : [];
            const workflowTasks = await Promise.all(pendingLogs.filter((log) => log.providerWorkflowRef).map(async (log): Promise<CanvasImageTask | null> => {
                if (!context.token) return { ...log.task!, status: "running" };
                if (!active()) return null;
                try {
                    const current = await getWorkflowTask(context.token, imageLogTaskId(log), context.signal);
                    if (!active()) return null;
                    if (current.status === "succeeded") {
                        if (!current.urls?.length) return { ...log.task!, id: current.id, status: "failed", progress: 100, error: { message: "工作流完成但没有返回图片" } };
                        const stored = await Promise.all(current.urls.map((url) => {
                            const storageKey = comfyOutputStorageKey(url);
                            return storageKey
                                ? Promise.resolve({ url, storageKey, width: 0, height: 0, bytes: 0, mimeType: "" })
                                : uploadImage(url, { token: context.token });
                        }));
                        if (!active()) return null;
                        return { ...log.task!, id: current.id, status: "completed", progress: 100, url: stored[0].url, image_url: stored[0].url, image_urls: stored.map((item) => item.url), imageStorage: stored, storageKey: stored[0].storageKey };
                    }
                    return { ...log.task!, id: current.id, status: current.status, progress: current.progress, error: current.error ? { message: current.error } : undefined };
                } catch (error) {
                    if (!active() || error instanceof Error && error.name === "AbortError") return null;
                    message.error(error instanceof Error ? error.message : "查询工作流任务失败");
                    return { ...log.task!, status: isRetryableWorkflowError(error) ? "running" : "failed", error: { message: error instanceof Error ? error.message : "查询工作流任务失败" } };
                }
            }));
            const tasks = [...normalTasks, ...workflowTasks.filter((task): task is CanvasImageTask => task !== null)];
            const taskById = new Map(tasks.map((task) => [task.id, task]));
            await Promise.all(
                pendingLogs.map(async (log) => {
                    const logActive = () => active() && !deletedLogIdsRef.current.has(log.id);
                    if (!logActive()) return;
                    const task = taskById.get(imageLogTaskId(log));
                    if (!task) {
                        const nextLog = { ...log, status: "失败" as const, durationMs: Date.now() - log.createdAt, failCount: 1, errors: ["图片任务不存在或未创建成功"], errorDetails: ["后端没有找到对应的图片任务"], lastPolledAt: Date.now() };
                        await saveLog(nextLog, logActive);
                        if (!logActive()) return;
                        setResults((value) => updateResultByLogId(value, log.id, { status: "failed", error: nextLog.errors[0], errorDetail: nextLog.errorDetails?.[0], durationMs: nextLog.durationMs, lastPolledAt: nextLog.lastPolledAt }));
                        return;
                    }
                    if ((task.image_urls?.length || 0) > 1) {
                        const nextLogs = imageLogsFromTask(log, task);
                        await Promise.all(nextLogs.map((nextLog) => saveLog(nextLog, logActive)));
                        if (!logActive()) return;
                        setResults((value) => value.filter((item) => !imageResultMatchesLog(item, nextLogs[0])));
                        return;
                    }

                    const nextLog = imageLogFromTask(log, task);
                    await saveLog(nextLog, logActive);
                    if (!logActive()) return;
                    if (nextLog.status === "生成中") {
                        setResults((value) => updateResultByLogId(value, log.id, { task, progress: task.progress, durationMs: nextLog.durationMs, lastPolledAt: nextLog.lastPolledAt }));
                    } else {
                        setResults((value) => value.filter((item) => !imageResultMatchesLog(item, nextLog)));
                    }
                }),
            );
        } finally {
            pendingLogs.forEach((log) => pollingLogIdsRef.current.delete(log.id));
        }
    };

    const createCategory = async (name: string) => {
        const trimmedName = name.trim();
        if (!trimmedName) {
            message.error("请输入分类名称");
            return null;
        }
        if (token !== useUserStore.getState().token || !owner) return null;
        const { categories, category } = await ensureImageCategory(trimmedName, owner);
        if (token !== useUserStore.getState().token) return null;
        setCategories(categories);
        return category ?? null;
    };

    const renameCategory = async (category: GenerationCategory, name: string) => {
        const trimmedName = name.trim();
        if (!trimmedName) {
            message.error("请输入分类名称");
            return;
        }
        if (token !== useUserStore.getState().token || !owner) return;
        const { categories } = await updateImageCategories(owner, (items) => ({
            categories: token === useUserStore.getState().token ? items.map((item) => item.id === category.id ? { ...item, name: trimmedName } : item) : items,
        }));
        if (token !== useUserStore.getState().token) return;
        setCategories(categories);
        message.success("已重命名分类");
    };

    const deleteCategory = (category: GenerationCategory) => {
        modal.confirm({
            title: "删除分类",
            content: `确定删除分类「${category.name}」吗？分类内的生成结果会移至未分类。`,
            okText: "删除",
            cancelText: "取消",
            okButtonProps: { danger: true },
            onOk: async () => {
                if (token !== useUserStore.getState().token || !owner) return;
                await queueLogWrite(async () => {
                    const deleted = deletedCategoryIdsRef.current;
                    const { categories: nextCategories, logs } = await updateImageCategories(owner, (items) => token === useUserStore.getState().token
                        ? { categories: items.filter((item) => item.id !== category.id), logs: logsRef.current }
                        : { categories: items, logs: null });
                    if (!logs) return;
                    const affectedLogs = logs.filter((log) => log.categoryIds.includes(category.id)).map((log) => ({ ...log, localOwner: owner, categoryIds: log.categoryIds.filter((id) => id !== category.id) }));
                    const same = token === useUserStore.getState().token;
                    deleted.add(category.id);
                    if (same) setCategories(nextCategories);
                    if (same && affectedLogs.length) {
                        logsRef.current = logsRef.current.map((log) => ({ ...log, categoryIds: log.categoryIds.filter((id) => id !== category.id) }));
                        setLogs((prev) => prev.map((log) => ({ ...log, categoryIds: log.categoryIds.filter((id) => id !== category.id) })));
                    }
                    await Promise.all(affectedLogs.map((log) => logStore.setItem(log.id, serializeLog(log))));
                    if (affectedLogs.length) await persistImageHistory(affectedLogs, nextCategories);
                    if (token === useUserStore.getState().token) message.success("已删除分类");
                });
            },
        });
    };

    const updateLogCategories = async (log: GenerationLog, categoryIds: string[] | ((current: string[]) => string[])) => {
        if (token !== useUserStore.getState().token || !owner) return;
        await queueLogWrite(async () => {
            if (token !== useUserStore.getState().token) return;
            const latest = logsRef.current.find((item) => item.id === log.id);
            if (!latest) return;
            const nextIds = (typeof categoryIds === "function" ? categoryIds(latest.categoryIds) : categoryIds).filter((id) => !deletedCategoryIdsRef.current.has(id));
            const nextLog = { ...latest, localOwner: owner, categoryIds: nextIds };
            logsRef.current = logsRef.current.map((item) => (item.id === log.id ? nextLog : item));
            setLogs((prev) => prev.map((item) => (item.id === log.id ? nextLog : item)));
            await logStore.setItem(log.id, serializeLog(nextLog));
            await persistImageHistory([nextLog], categories);
            if (token === useUserStore.getState().token) message.success(nextIds.length ? "已更新分类" : "已移至未分类");
        });
    };

    const toggleLogCategory = async (log: GenerationLog, categoryId: string) => {
        await updateLogCategories(log, (current) => (current.includes(categoryId) ? current.filter((id) => id !== categoryId) : [...current, categoryId]));
    };

    const previewGenerationLog = async (log: GenerationLog) => {
        setPreviewLog(log);
        setPrompt(log.prompt);
        setReferences(log.references || []);
        updateConfig("imageWorkflowRef", log.providerWorkflowRef);
        const nextModel = log.config.imageModel || log.model;
        const nextChannelId = resolveImageChannelId(effectiveConfig, nextModel, imageTaskChannelId(log.task), log.config.imageChannelId, log.config.activeChannelId);
        if (nextModel) updateConfig("imageModel", nextModel);
        if (nextChannelId) {
            updateConfig("imageChannelId", nextChannelId);
            updateConfig("activeChannelId", nextChannelId);
        }
        updateConfig("imageOutputFormat", log.config.imageOutputFormat || "");
        if (log.config.quality) updateConfig("quality", log.config.quality);
        if (log.config.size) updateConfig("size", log.config.size);
        if (log.config.count) updateConfig("count", log.config.count);
        if (log.config.apiMode) updateConfig("apiMode", log.config.apiMode);
        if (typeof log.config.streamImages === "boolean") updateConfig("streamImages", log.config.streamImages);
        if (log.config.streamPartialImages) updateConfig("streamPartialImages", log.config.streamPartialImages);
        if (typeof log.config.responseFormatB64Json === "boolean") updateConfig("responseFormatB64Json", log.config.responseFormatB64Json);
        if (typeof log.config.codexCli === "boolean") updateConfig("codexCli", log.config.codexCli);
    };

    const copyPrompt = async (text: string) => {
        await navigator.clipboard.writeText(text);
        message.success("提示词已复制");
    };

    const buildRequestSnapshot = ({ promptText = prompt, referenceItems = references, taskCount = generationCount, configOverride, workflowRef = config.imageWorkflowRef }: { promptText?: string; referenceItems?: ReferenceImage[]; taskCount?: number; configOverride?: Partial<GenerationLogConfig>; workflowRef?: WorkflowRef | null } = {}) => {
        const text = promptText.trim();
        if (!text && !workflowRef) {
            message.error("请输入生图提示词");
            return null;
        }
        const baseConfig = { ...effectiveConfig, ...configOverride };
        const requestModel = configOverride?.imageModel || configOverride?.model || model;
        const requestChannelId = resolveImageChannelId(baseConfig, requestModel, configOverride?.imageChannelId, configOverride?.activeChannelId, baseConfig.imageChannelId, baseConfig.activeChannelId);
        const requestConfig = { ...baseConfig, model: requestModel, imageModel: requestModel, activeChannelId: requestChannelId, imageChannelId: requestChannelId, count: "1" };
        if (workflowRef && !token) { message.warning("工作流生成请先登录"); return null; }
        if (!workflowRef && !isAiConfigReady(requestConfig, requestModel)) {
            message.warning("请先完成配置");
            openConfigDialog(true);
            return null;
        }
        return {
            text,
            requestConfig,
            displayConfig: buildGenerationLogConfig({ ...requestConfig, count: String(taskCount) }),
            references: [...referenceItems],
            workflowRef: workflowRef || undefined,
        };
    };

    const runGenerationTask = async (resultId: string, snapshot: RequestSnapshot) => {
        const itemStartedAt = performance.now();
        try {
            const result = snapshot.references.length ? await requestEdit(snapshot.requestConfig, snapshot.text, snapshot.references) : await requestGeneration(snapshot.requestConfig, snapshot.text);
            const image = result[0];
            if (!image) throw new Error("接口没有返回图片");
            const meta = image.width && image.height && image.mimeType ? { width: image.width, height: image.height, mimeType: image.mimeType } : await readImageMeta(image.dataUrl);
            const nextImage: GeneratedImage = { ...image, durationMs: performance.now() - itemStartedAt, width: meta.width, height: meta.height, bytes: image.bytes || getDataUrlByteSize(image.dataUrl), mimeType: image.mimeType || (image.dataUrl.startsWith("data:") ? meta.mimeType : undefined) };
            setResults((value) => updateResult(value, resultId, { status: "success", image: nextImage, durationMs: nextImage.durationMs }));
            return nextImage;
        } catch (error) {
            setResults((value) => updateResult(value, resultId, { status: "failed", error: errorMessage(error), errorDetail: errorDetail(error), durationMs: performance.now() - itemStartedAt }));
            throw error;
        }
    };

    const retryResult = (result: GenerationResult) => {
        const retryChannelId = imageTaskChannelId(result.task);
        const snapshot = buildRequestSnapshot({ promptText: result.prompt, referenceItems: result.references, taskCount: 1, configOverride: { ...result.config, ...(retryChannelId ? { imageChannelId: retryChannelId, activeChannelId: retryChannelId } : {}) }, workflowRef: result.providerWorkflowRef || null });
        if (!snapshot) return;
        setResults((value) => value.filter((item) => item.id !== result.id));
        void submitGenerationBatch(snapshot);
    };

    const handleWorkflowTaskStarted = (task: WorkflowExternalTaskStart) => {
        if (usesBackendImageTasks(effectiveConfig)) {
            setResultViewMode("all");
            setActiveResultCategoryId(null);
            return;
        }
        const configSnapshot = buildGenerationLogConfig({
            ...effectiveConfig,
            ...task.config,
            model: task.model,
            imageModel: task.model,
            apiMode: task.apiMode,
            count: String(task.count),
        });
        const pendingItems: GenerationResult[] = Array.from({ length: task.count }, (_, index) => ({
            id: createWorkflowResultId(task.taskId, index),
            status: "pending",
            createdAt: task.startedAt,
            prompt: task.prompt,
            model: task.model,
            config: configSnapshot,
            references: task.references || [],
            workflowId: task.workflowId,
            workflowName: task.workflowName,
            workflowInputs: task.inputs,
            workflowTaskId: task.taskId,
        }));
        setResultViewMode("all");
        setActiveResultCategoryId(null);
        setResults((value) => [...pendingItems, ...value]);
        setNow(Date.now());
    };

    const handleWorkflowTaskSuccess = (task: WorkflowExternalTaskSuccess) => {
        if (token !== useUserStore.getState().token) return;
        setResults((value) => {
            const next = [...value];
            task.images.forEach((image, index) => {
                const resultId = createWorkflowResultId(task.taskId, index);
                const existingIndex = next.findIndex((item) => item.id === resultId);
                const nextImage: GeneratedImage = {
                    id: image.id,
                    dataUrl: image.imageUrl,
                    storageKey: image.storageKey,
                    durationMs: image.durationMs || task.durationMs,
                    width: image.width,
                    height: image.height,
                    bytes: image.bytes,
                    mimeType: image.mimeType,
                };
                if (existingIndex >= 0) {
                    next[existingIndex] = { ...next[existingIndex], status: "success", image: nextImage, durationMs: task.durationMs };
                } else {
                    next.unshift({
                        id: resultId,
                        status: "success",
                        createdAt: task.endedAt,
                        prompt: image.prompt,
                        model: effectiveConfig.imageModel || effectiveConfig.model,
                        config: buildGenerationLogConfig(effectiveConfig),
                        references: [],
                        image: nextImage,
                        durationMs: task.durationMs,
                        workflowId: image.workflowId,
                        workflowName: image.workflowName,
                        workflowTaskId: task.taskId,
                    });
                }
            });
            return next;
        });
        setResultViewMode("all");
        setActiveResultCategoryId(null);
        void Promise.all([refreshLogs(), refreshCategories()]).then(() => {
            setResults((value) => value.filter((item) => item.workflowTaskId !== task.taskId));
        });
    };

    const handleWorkflowTaskFailure = (task: WorkflowExternalTaskFailure) => {
        setResults((value) =>
            value.map((item) =>
                item.workflowTaskId === task.taskId
                    ? {
                          ...item,
                          status: "failed",
                          error: task.error,
                          durationMs: task.durationMs,
                      }
                    : item,
            ),
        );
    };

    const workbench = (
        <WorkbenchPanel
            layout={workbenchLayout}
            prompt={prompt}
            references={references}
            config={effectiveConfig}
            model={model}
            canGenerate={canGenerate}
            pendingCount={pendingCount}
            updateConfig={updateConfig}
            openConfigDialog={openConfigDialog}
            onLayoutChange={setWorkbenchLayout}
            onPromptChange={setPrompt}
            onOpenPromptLibrary={(mode = "prompt") => { setPromptDialogMode(mode); setPromptDialogOpen(true); }}
            onOpenAssetPicker={() => setAssetPickerOpen(true)}
            onPastePrompt={() => void pastePromptFromClipboard()}
            onClearPrompt={clearPrompt}
            onPasteReferences={() => void addReferences("clipboard")}
            onUploadReferences={() => fileInputRef.current?.click()}
            onRemoveReference={(id) => void removeReference(id)}
            onGenerate={() => void generate()}
            uploadingCount={uploadingCount}
        />
    );
    const output = (
        <ResultsPanel
            className={workbenchLayout === "side" ? undefined : "min-h-[360px] flex-1 pb-40 lg:pb-44"}
            results={results}
            logs={logs}
            categories={categories}
            resultViewMode={resultViewMode}
            activeCategoryId={activeResultCategoryId}
            pendingCount={pendingCount}
            now={now}
            selectedLogIds={selectedLogIds}
            activeLogId={previewLog?.id}
            onSelectedLogIdsChange={setSelectedLogIds}
            onCreateSession={createSession}
            onResultViewModeChange={setResultViewMode}
            onActiveCategoryChange={setActiveResultCategoryId}
            onCreateCategory={createCategory}
            onRenameCategory={(category, name) => void renameCategory(category, name)}
            onDeleteCategory={deleteCategory}
            onToggleLogCategory={(log, categoryId) => void toggleLogCategory(log, categoryId)}
            onClearLogCategories={(log) => void updateLogCategories(log, [])}
            onDeleteSelected={() => setDeleteConfirmOpen(true)}
            onDeleteLog={deleteLog}
            onPreviewLog={(log) => void previewGenerationLog(log)}
            onRetryLog={(log) => void retryLog(log)}
            onCopyPrompt={copyPrompt}
            onEdit={addResultToReferences}
            onMaskEdit={openMaskEdit}
            onDownload={downloadImage}
            onSaveAsset={saveResultToAssets}
            syncingImageIds={syncingImageIds}
            onSyncResult={syncResultImage}
            onSyncLog={syncLogImage}
            onRetry={retryResult}
        />
    );

    return (
        <div className="flex h-full flex-col overflow-hidden bg-stone-50 text-stone-900 dark:bg-stone-950 dark:text-stone-100">
            <main className={`${workbenchLayout === "side" ? "grid grid-cols-1 lg:grid-cols-[420px_minmax(0,1fr)]" : "relative flex flex-col"} min-h-0 flex-1 gap-3 overflow-y-auto p-3 lg:overflow-hidden`}>
                {workbenchLayout === "side" ? <>{workbench}{output}</> : <>{output}{workbench}</>}
            </main>
            <button
                ref={workflowButtonRef}
                type="button"
                className="fixed z-50 inline-flex touch-none select-none items-center gap-2 rounded-full border border-sky-300/70 bg-white/90 px-4 py-3 text-sm font-semibold text-stone-950 shadow-[0_18px_50px_rgba(14,165,233,0.28),0_8px_18px_rgba(0,0,0,0.14)] ring-1 ring-white/70 backdrop-blur-xl transition hover:-translate-y-0.5 hover:border-sky-300 hover:bg-white hover:shadow-[0_22px_64px_rgba(14,165,233,0.36),0_10px_22px_rgba(0,0,0,0.18)] dark:border-sky-400/40 dark:bg-stone-900/88 dark:text-stone-100 dark:ring-white/10 dark:hover:bg-stone-900"
                style={{
                    left: (typeof window === "undefined" ? defaultWorkflowButtonPosition() : clampWorkflowButtonPosition(workflowButtonPosition.x || workflowButtonPosition.y ? workflowButtonPosition : defaultWorkflowButtonPosition())).x,
                    top: (typeof window === "undefined" ? defaultWorkflowButtonPosition() : clampWorkflowButtonPosition(workflowButtonPosition.x || workflowButtonPosition.y ? workflowButtonPosition : defaultWorkflowButtonPosition())).y
                }}
                onPointerDown={handleWorkflowButtonPointerDown}
                onPointerMove={handleWorkflowButtonPointerMove}
                onPointerUp={handleWorkflowButtonPointerUp}
                onClick={() => {
                    if (workflowButtonDragRef.current?.moved) {
                        workflowButtonDragRef.current = null;
                        return;
                    }
                    workflowButtonDragRef.current = null;
                    setWorkflowDrawerOpen(true);
                }}
            >
                <span className="absolute -right-0.5 -top-0.5 size-2.5 rounded-full bg-sky-400 shadow-[0_0_18px_rgba(56,189,248,0.9)]" />
                <WandSparkles className="size-4 text-sky-500 dark:text-sky-300" />
                工作流
            </button>
            <Drawer title="创作工作流" placement="right" size="min(1120px, 92vw)" open={workflowDrawerOpen}  onClose={() => setWorkflowDrawerOpen(false)} styles={{ body: { padding: 0 } }} destroyOnHidden={false}>
                <CreativeWorkflowWorkspace
                    embedded
                    hideTaskList
                    seriesResultRef={seriesResultRef}
                    onWorkflowTaskStarted={handleWorkflowTaskStarted}
                    onWorkflowTaskSuccess={handleWorkflowTaskSuccess}
                    onWorkflowTaskFailure={handleWorkflowTaskFailure}
                    onGenerationLogSaved={() => {
                        if (token !== useUserStore.getState().token) return;
                        void Promise.all([refreshLogs(), refreshCategories()]);
                    }}
                />
            </Drawer>
            <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                className="hidden"
                onChange={(event) => {
                    void addReferences(event.target.files);
                    event.target.value = "";
                }}
            />
            <PromptSelectDialog open={promptDialogOpen} mode={promptDialogMode} onOpenChange={setPromptDialogOpen} onSelect={setPrompt} onSelectImage={(item) => void insertPickedAsset({ kind: "image", dataUrl: item.coverUrl.trim(), title: item.title, source: "library" })} />
            <AssetPickerModal open={assetPickerOpen} defaultTab="my-assets" onInsert={(payload) => void insertPickedAsset(payload)} onClose={() => setAssetPickerOpen(false)} />
            {maskEditTarget ? (
                <CanvasNodeMaskEditDialog
                    dataUrl={maskEditTarget.image.dataUrl}
                    open={maskEditTarget.open}
                    config={effectiveConfig}
                    model={maskEditTarget.model}
                    channelId={maskEditTarget.channelId}
                    onModelChange={(nextModel, channelId) => setMaskEditTarget((value) => value ? { ...value, model: nextModel, channelId: channelId || "" } : value)}
                    onMissingConfig={() => openConfigDialog(true)}
                    onClose={() => setMaskEditTarget((value) => value ? { ...value, open: false } : value)}
                    onConfirm={(payload) => void submitMaskEdit(payload)}
                />
            ) : null}
            <Modal title="删除生成记录" open={deleteConfirmOpen} onCancel={() => setDeleteConfirmOpen(false)} onOk={deleteSelectedLogs} okText="删除" okButtonProps={{ danger: true }} cancelText="取消">
                确定删除选中的 {selectedLogIds.length} 条生成记录吗？
            </Modal>
        </div>
    );
}

const quickQualityOptions = [
    { value: "auto", label: "自动" },
    { value: "high", label: "高 · 4K" },
    { value: "medium", label: "中 · 2K" },
    { value: "low", label: "低 · 1K" },
];

function WorkbenchPanel({
    layout,
    prompt,
    references,
    config,
    model,
    canGenerate,
    pendingCount,
    updateConfig,
    openConfigDialog,
    onLayoutChange,
    onPromptChange,
    onOpenPromptLibrary,
    onOpenAssetPicker,
    onPastePrompt,
    onClearPrompt,
    onPasteReferences,
    onUploadReferences,
    onRemoveReference,
    onGenerate,
    uploadingCount,
}: {
    layout: WorkbenchLayout;
    prompt: string;
    references: ReferenceImage[];
    config: AiConfig;
    model: string;
    canGenerate: boolean;
    pendingCount: number;
    updateConfig: UpdateAiConfig;
    openConfigDialog: (shouldPromptContinue?: boolean) => void;
    onLayoutChange: (layout: WorkbenchLayout) => void;
    onPromptChange: (value: string) => void;
    onOpenPromptLibrary: (mode?: "prompt" | "image") => void;
    onOpenAssetPicker: () => void;
    onPastePrompt: () => void;
    onClearPrompt: () => void;
    onPasteReferences: () => void;
    onUploadReferences: () => void;
    onRemoveReference: (id: string) => void;
    onGenerate: () => void;
    uploadingCount: number;
}) {
    const [bottomSettingsCollapsed, setBottomSettingsCollapsed] = useState(true);

    if (layout === "bottom") {
        return (
            <div className="pointer-events-none fixed inset-x-0 bottom-5 z-40 flex justify-center px-5 sm:bottom-7 sm:px-10 md:left-[var(--app-sidebar-width,12rem)] lg:px-16">
                <div className="pointer-events-auto w-full max-w-5xl rounded-[24px] bg-white/65 p-4 shadow-[0_32px_100px_rgba(15,23,42,.22),0_10px_34px_rgba(15,23,42,.10)] ring-1 ring-white/50 backdrop-blur-2xl dark:bg-stone-950/60 dark:ring-white/10 dark:shadow-[0_34px_110px_rgba(0,0,0,.58)]">
                    <div className="flex flex-col gap-3">
                        <div className="grid gap-2 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-start">
                            <Input.TextArea
                                value={prompt}
                                onChange={(event) => onPromptChange(event.target.value)}
                                placeholder="描述你想生成的图片，可输入 @ 来指定参考图..."
                                autoSize={{ minRows: 2, maxRows: 4 }}
                                className="rounded-2xl"
                                onPressEnter={(event) => {
                                    if (!event.shiftKey && canGenerate) onGenerate();
                                }}
                            />
                            <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
                                <Button title="清空输入" icon={<Trash2 className="size-4" />} onClick={onClearPrompt} />
                                <Button title="提示词库" icon={<BookOpen className="size-4" />} onClick={() => onOpenPromptLibrary("prompt")} />
                                <Button title="我的素材" icon={<FolderPlus className="size-4" />} onClick={onOpenAssetPicker} />
                                <Button
                                    title="参数配置"
                                    className={`lg:hidden ${!bottomSettingsCollapsed ? "!bg-sky-500/10 !text-sky-500 !border-sky-500/30" : ""}`}
                                    icon={<SlidersHorizontal className="size-4" />}
                                    onClick={() => setBottomSettingsCollapsed(!bottomSettingsCollapsed)}
                                />
                                <Button title="切换到侧边工作台" icon={<PanelLeft className="size-4" />} onClick={() => onLayoutChange("side")} />
                                <Button type="primary" className="h-9 rounded-xl lg:!hidden font-medium px-4" icon={<Sparkles className="size-4" />} disabled={!canGenerate} onClick={onGenerate}>
                                    {pendingCount ? `${pendingCount} 生成中` : "开始创作"}
                                </Button>
                            </div>
                        </div>
                        <div className={`grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-[1.3fr_1.1fr_0.9fr_0.9fr_0.9fr_0.85fr_0.8fr_0.8fr_auto_auto] ${bottomSettingsCollapsed ? "hidden lg:grid" : "grid"}`}>
                            <label className="grid gap-1 text-xs text-stone-500 dark:text-stone-400">
                                模型
                                <ModelPicker
                                    config={config}
                                    value={model}
                                    capability="image"
                                    channelId={config.imageChannelId}
                                    workflowRef={config.imageWorkflowRef}
                                    onWorkflowChange={(value) => updateConfig("imageWorkflowRef", value)}
                                    onChange={(value, channelId) => {
                                        updateConfig("imageModel", value);
                                        if (channelId) updateConfig("imageChannelId", channelId);
                                    }}
                                    className="canvas-compact-control !h-11 !rounded-xl"
                                    onMissingConfig={() => openConfigDialog(false)}
                                    fullWidth
                                />
                            </label>
                            <label className="grid gap-1 text-xs text-stone-500 dark:text-stone-400">
                                接口模式
                                <div className="flex h-11 items-center rounded-xl border border-stone-200 bg-background px-2.5 dark:border-stone-800">
                                    <Segmented
                                        size="small"
                                        className="canvas-config-mode !rounded-md !p-0.5 w-full"
                                        value={config.apiMode}
                                        onChange={(value) => updateConfig("apiMode", value as "images" | "responses" | "chat")}
                                        options={[
                                            { value: "images", label: "images" },
                                            { value: "responses", label: "responses" },
                                            { value: "chat", label: "chat" },
                                        ]}
                                    />
                                </div>
                            </label>
                            <QuickSelect label="尺寸" value={config.size || "auto"} options={imageSizeOptions} onChange={(value) => updateConfig("size", value)} />
                            <QuickSelect label="质量" value={config.quality || "auto"} options={quickQualityOptions} onChange={(value) => updateConfig("quality", value)} />
                            <QuickNumber label="数量" value={config.count || "1"} min={1} max={10} onChange={(value) => updateConfig("count", value)} />
                            <ReferenceQuickActions references={references} onUploadReferences={onUploadReferences} />
                            <Button type="primary" className="h-11 min-w-28 rounded-xl hidden lg:inline-flex" icon={<Sparkles className="size-4" />} disabled={!canGenerate} onClick={onGenerate}>
                                {pendingCount ? `${pendingCount} 生成中` : "开始创作"}
                            </Button>
                        </div>
                        {references.length || uploadingCount > 0 ? <ReferenceStrip className="mt-3" references={references} compact onRemoveReference={onRemoveReference} uploadingCount={uploadingCount} /> : null}
                    </div>
                </div>
            </div>
        );
    }

    return (
        <div className="flex min-h-[420px] flex-col overflow-hidden rounded-lg border border-stone-200 bg-card shadow-sm dark:border-stone-800 lg:min-h-0">
            <div className="shrink-0 p-4 pb-3">
                <WorkbenchHeader currentLayout={layout} onLayoutChange={onLayoutChange} />
            </div>
            <div className="thin-scrollbar min-h-0 flex-1 space-y-3 overflow-y-auto px-4 pb-3">
                <section className="overflow-hidden rounded-lg border border-stone-200 bg-background dark:border-stone-800">
                    <div className="px-3 py-2">
                        <span className="font-medium text-sm">提示词</span>
                    </div>
                    <div className="border-t border-stone-200 p-3 dark:border-stone-800 space-y-2">
                        <div className="flex flex-wrap gap-1">
                            <Button size="small" icon={<ClipboardPaste className="size-3.5" />} onClick={onPastePrompt}>读取剪贴板</Button>
                            <Button size="small" icon={<Trash2 className="size-3.5" />} onClick={onClearPrompt}>清空</Button>
                            <Button size="small" icon={<BookOpen className="size-3.5" />} onClick={() => onOpenPromptLibrary("prompt")}>提示词库</Button>
                            <Button size="small" icon={<FolderPlus className="size-3.5" />} onClick={onOpenAssetPicker}>我的素材</Button>
                        </div>
                        <Input.TextArea value={prompt} onChange={(event) => onPromptChange(event.target.value)} rows={6} placeholder="描述画面主体、风格、构图、光线和用途" />
                    </div>
                </section>

                <section className="overflow-hidden rounded-lg border border-stone-200 bg-background dark:border-stone-800">
                    <div className="flex items-center gap-2 px-3 py-2">
                        <span className="font-medium text-sm">参考图</span>
                        <Tag className="m-0 text-xs">{references.length}</Tag>
                    </div>
                    <div className="border-t border-stone-200 p-3 dark:border-stone-800 space-y-2">
                        <div className="flex flex-wrap gap-1">
                            <Button size="small" icon={<ClipboardPaste className="size-3.5" />} onClick={onPasteReferences}>剪切板</Button>
                            <Button size="small" icon={<Upload className="size-3.5" />} onClick={onUploadReferences}>上传</Button>
                            <Button size="small" icon={<FolderPlus className="size-3.5" />} onClick={onOpenAssetPicker}>从素材库选择</Button>
                            <Button size="small" icon={<BookOpen className="size-3.5" />} onClick={() => onOpenPromptLibrary("image")}>从提示词库选择</Button>
                        </div>
                        <ReferenceStrip references={references} onRemoveReference={onRemoveReference} uploadingCount={uploadingCount} />
                    </div>
                </section>

                <div className="space-y-3">
                    <GenerationSettings config={config} model={model} updateConfig={updateConfig} openConfigDialog={openConfigDialog} />
                </div>
            </div>
            <div className="shrink-0 border-t border-stone-200 p-4 dark:border-stone-800">
                <Button type="primary" size="large" block icon={<Sparkles className="size-4" />} disabled={!canGenerate} onClick={onGenerate}>
                    {pendingCount ? `继续提交（${pendingCount} 个生成中）` : "开始生成"}
                </Button>
            </div>
        </div>
    );
}

function WorkbenchHeader({ currentLayout, onLayoutChange, compact = false }: { currentLayout: WorkbenchLayout; onLayoutChange: (layout: WorkbenchLayout) => void; compact?: boolean }) {
    return (
        <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
                <h1 className={`${compact ? "text-base" : "text-2xl"} font-semibold text-stone-950 dark:text-stone-100`}>生图工作台</h1>
            </div>
            <div className="flex shrink-0 rounded-lg border border-stone-200 bg-stone-50 p-1 dark:border-stone-800 dark:bg-stone-900">
                <Button size="small" type={currentLayout === "side" ? "primary" : "text"} icon={<PanelLeft className="size-3.5" />} onClick={() => onLayoutChange("side")}>
                    侧边
                </Button>
                <Button size="small" type={currentLayout === "bottom" ? "primary" : "text"} icon={<PanelBottom className="size-3.5" />} onClick={() => onLayoutChange("bottom")}>
                    底部
                </Button>
            </div>
        </div>
    );
}

function ReferenceStrip({ references, compact = false, className = "", onRemoveReference, uploadingCount = 0 }: { references: ReferenceImage[]; compact?: boolean; className?: string; onRemoveReference: (id: string) => void; uploadingCount?: number }) {
    return (
        <div
            className={`hover-scrollbar hover-scrollbar-hint flex w-full min-w-0 max-w-full gap-2 overflow-x-scroll overflow-y-hidden rounded-lg border border-dashed border-stone-300 p-2 overscroll-x-contain dark:border-stone-700 ${compact ? "min-h-14" : "min-h-24 pb-3"} ${className}`}
            onWheel={(event) => {
                if (event.currentTarget.scrollWidth <= event.currentTarget.clientWidth) return;
                event.preventDefault();
                event.currentTarget.scrollLeft += event.deltaY;
            }}
        >
            {references.map((item) => (
                <div key={item.id} className={`${compact ? "size-12" : "size-20"} group relative shrink-0 overflow-hidden rounded-md border border-stone-200 dark:border-stone-800`}>
                    <Image
                        src={item.dataUrl || undefined}
                        alt={item.name}
                        className="size-full object-cover cursor-pointer"
                        style={{ width: "100%", height: "100%", objectFit: "cover" }}
                        preview={{
                            mask: "点击预览",
                        }}
                    />
                    <button type="button" className="absolute right-1 top-1 hidden z-10 size-6 items-center justify-center rounded bg-black/60 text-white group-hover:flex" onClick={() => onRemoveReference(item.id)} aria-label="移除参考图">
                        <Trash2 className="size-3.5" />
                    </button>
                </div>
            ))}
            {Array.from({ length: uploadingCount }).map((_, i) => (
                <div key={`loading-${i}`} className={`${compact ? "size-12" : "size-20"} shrink-0 flex items-center justify-center rounded-md border border-stone-200 dark:border-stone-800 bg-stone-100/50 dark:bg-stone-900/50`}>
                    <LoaderCircle className="size-5 animate-spin text-stone-400" />
                </div>
            ))}
            {!references.length && !uploadingCount ? <div className="flex min-w-full items-center justify-center text-sm text-stone-500">暂无参考图</div> : null}
        </div>
    );
}

function ReferenceQuickActions({ references, onUploadReferences }: { references: ReferenceImage[]; onUploadReferences: () => void }) {
    return (
        <div className="flex h-11 items-center gap-1 rounded-xl border border-stone-200 bg-background px-2 dark:border-stone-800">
            {references[0] ? <img src={references[0].dataUrl || undefined} alt={references[0].name} className="size-7 rounded object-cover" /> : null}
            {references.length ? <span className="min-w-7 text-xs text-stone-500">{references.length} 张</span> : null}
            <Button size="small" type="text" icon={<Upload className="size-3.5" />} onClick={onUploadReferences} />
        </div>
    );
}

function QuickSelect({ label, value, options, onChange }: { label: string; value: string; options: { value: string; label: string }[]; onChange: (value: string) => void }) {
    return (
        <label className="grid gap-1 text-xs text-stone-500 dark:text-stone-400">
            {label}
            <select className="h-11 min-w-0 rounded-xl border border-stone-200 bg-background px-3 text-sm text-stone-900 outline-none dark:border-stone-800 dark:text-stone-100" value={value} onChange={(event) => onChange(event.target.value)}>
                {options.map((item) => (
                    <option key={item.value} value={item.value}>
                        {item.label}
                    </option>
                ))}
            </select>
        </label>
    );
}

function QuickNumber({ label, value, min, max, disabled, onChange }: { label: string; value: string; min: number; max: number; disabled?: boolean; onChange: (value: string) => void }) {
    return (
        <label className="grid gap-1 text-xs text-stone-500 dark:text-stone-400">
            {label}
            <input
                className="h-11 min-w-0 rounded-xl border border-stone-200 bg-background px-3 text-sm text-stone-900 outline-none disabled:opacity-50 dark:border-stone-800 dark:text-stone-100"
                type="number"
                min={min}
                max={max}
                disabled={disabled}
                value={value}
                onChange={(event) => onChange(String(Math.max(min, Math.min(max, Number(event.target.value) || min))))}
            />
        </label>
    );
}

function settingsSummary(config: AiConfig, model: string) {
    return [
        model,
        imageSizeLabel(config.size || "auto"),
        imageQualityLabel(config.quality || "auto"),
        `${config.count || "1"} 张`,
        config.apiMode !== "chat" && config.streamImages ? `流式 ${config.streamPartialImages || "1"}` : "非流式",
    ].join(" · ");
}

function ResultsPanel({
    className = "",
    results,
    logs,
    categories,
    resultViewMode,
    activeCategoryId,
    pendingCount,
    now,
    selectedLogIds,
    activeLogId,
    onSelectedLogIdsChange,
    onCreateSession,
    onResultViewModeChange,
    onActiveCategoryChange,
    onCreateCategory,
    onRenameCategory,
    onDeleteCategory,
    onToggleLogCategory,
    onClearLogCategories,
    onDeleteSelected,
    onDeleteLog,
    onPreviewLog,
    onRetryLog,
    onCopyPrompt,
    onEdit,
    onMaskEdit,
    onDownload,
    onSaveAsset,
    syncingImageIds,
    onSyncResult,
    onSyncLog,
    onRetry,
}: {
    className?: string;
    results: GenerationResult[];
    logs: GenerationLog[];
    categories: GenerationCategory[];
    resultViewMode: ResultViewMode;
    activeCategoryId: string | null;
    pendingCount: number;
    now: number;
    selectedLogIds: string[];
    activeLogId?: string;
    onSelectedLogIdsChange: (ids: string[]) => void;
    onCreateSession: () => void;
    onResultViewModeChange: (mode: ResultViewMode) => void;
    onActiveCategoryChange: (id: string | null) => void;
    onCreateCategory: (name: string) => Promise<GenerationCategory | null>;
    onRenameCategory: (category: GenerationCategory, name: string) => void;
    onDeleteCategory: (category: GenerationCategory) => void;
    onToggleLogCategory: (log: GenerationLog, categoryId: string) => void;
    onClearLogCategories: (log: GenerationLog) => void;
    onDeleteSelected: () => void;
    onDeleteLog: (log: GenerationLog) => void;
    onPreviewLog: (log: GenerationLog) => void;
    onRetryLog: (log: GenerationLog) => void;
    onCopyPrompt: (text: string) => void | Promise<void>;
    onEdit: (image: GeneratedImage, index: number) => void;
    onMaskEdit: (log: GenerationLog, image: GeneratedImage) => void;
    onDownload: (image: GeneratedImage, index: number) => void;
    onSaveAsset: (image: GeneratedImage, index: number) => void;
    syncingImageIds: string[];
    onSyncResult: (resultId: string, image: GeneratedImage, index: number) => void;
    onSyncLog: (log: GenerationLog, image: GeneratedImage, index: number) => void;
    onRetry: (result: GenerationResult) => void;
}) {
    const { message } = App.useApp();
    const [creatingCategory, setCreatingCategory] = useState(false);
    const [categoryName, setCategoryName] = useState("");
    useSyncExternalStore(subscribeImagePreviews, getImagePreviewRevision, getImagePreviewRevision);
    const liveImageIds = new Set(results.map((result) => result.image?.id).filter((id): id is string => Boolean(id)));
    const liveLogIds = new Set(results.flatMap(imageResultIdentityKeys));
    const index = historyIndex.get(logs);
    const onlyPendingHidden = index && !liveImageIds.size && index.pending.every((i) => liveLogIds.has(logs[i].id.trim())) &&
        ![...liveLogIds].some((key) => index.finishedKeys.has(key));
    const base = !results.length ? logs : onlyPendingHidden ? index.finished :
        logs.filter((l) => !imageLogIdentityKeys(l).some((key) => liveLogIds.has(key)) && !l.images.some((image) => liveImageIds.has(image.id)));
    const { categoryGroups, visibleLogs, allVisibleLogsSelected, selectedImages, selected } = useMemo(() => {
        const grouped = resultViewMode === "category";
        const categoryGroups = grouped && !activeCategoryId ? categories.map((category) => ({
            category, logs: base.filter((l) => l.categoryIds.includes(category.id)),
        })) : [];
        const visibleLogs = grouped ? base.filter((l) => activeCategoryId ? l.categoryIds.includes(activeCategoryId) : !l.categoryIds.length) : base;
        const selected = new Set(selectedLogIds);
        const allVisibleLogsSelected = visibleLogs.length > 0 && visibleLogs.every((l) => selected.has(l.id));
        const selectedImages = visibleLogs.flatMap((l) => selected.has(l.id) ? l.images.filter((i) => i.dataUrl) : []);
        return { categoryGroups, visibleLogs, allVisibleLogsSelected, selectedImages, selected };
    }, [base, categories, resultViewMode, activeCategoryId, selectedLogIds]);
    const activeCategory = activeCategoryId ? categories.find((c) => c.id === activeCategoryId) : null;
    const totalCount = results.length + visibleLogs.length + categoryGroups.length;
    const shouldShowGrid = totalCount > 0;
    const toggleVisibleLogs = () => onSelectedLogIdsChange(allVisibleLogsSelected ? selectedLogIds.filter((id) => !visibleLogs.some((log) => log.id === id)) : Array.from(new Set([...selectedLogIds, ...visibleLogs.map((log) => log.id)])));
    const downloadSelectedImages = async () => {
        if (selectedImages.length === 1) return onDownload(selectedImages[0], 0);
        const hide = message.loading("正在下载...", 0);
        try {
            const files = (
                await Promise.all(
                    selectedImages.map(async (image, index) => {
                        const dataUrl = await imageToDataUrl(image).catch(() => "");
                        if (!dataUrl) return null;
                        const file = await readRemoteImageFile(await fetch(dataUrl), `image-${index + 1}`, image.mimeType).catch(() => null);
                        return file ? { name: file.name, data: file } : null;
                    }),
                )
            ).filter((item): item is { name: string; data: File } => Boolean(item));
            if (files.length) saveAs(await createZip(files), "生成图片.zip");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "图片下载失败");
        } finally {
            hide();
        }
    };
    const createCategory = async () => {
        const name = categoryName.trim();
        if (!name) {
            message.error("请输入分类名称");
            return;
        }
        const category = await onCreateCategory(name);
        if (!category) return;
        setCategoryName("");
        setCreatingCategory(false);
    };

    useEffect(() => {
        if (activeCategoryId && !categories.some((category) => category.id === activeCategoryId)) onActiveCategoryChange(null);
    }, [activeCategoryId, categories, onActiveCategoryChange]);

    useEffect(() => {
        [...results.flatMap((result) => result.image ? [result.image] : []), ...logs.flatMap((log) => log.images)]
            .forEach((image) => void ensureImagePreview(`image-result:${image.id}`, image.dataUrl, image.storageKey));
    }, [logs, results]);

    return (
        <div className={`thin-scrollbar rounded-lg border border-stone-200 bg-card p-4 shadow-sm dark:border-stone-800 lg:min-h-0 lg:overflow-y-auto lg:p-5 ${className}`}>
            <div className="mb-4 flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2">
                    <History className="size-4 text-stone-400" />
                    <h2 className="truncate text-xl font-semibold">{activeCategory ? activeCategory.name : "全部结果"}</h2>
                    <Tag className="m-0">{totalCount}</Tag>
                    {pendingCount ? <Tag className="m-0 px-2 py-1">{pendingCount} 个生成中</Tag> : null}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                    {activeCategory ? (
                        <Button size="small" onClick={() => onActiveCategoryChange(null)}>
                            返回分类
                        </Button>
                    ) : null}
                    <div className="flex shrink-0 rounded-lg border border-stone-200 bg-stone-50 p-1 dark:border-stone-800 dark:bg-stone-900">
                        <Button
                            size="small"
                            type={resultViewMode === "all" ? "primary" : "text"}
                            onClick={() => {
                                onActiveCategoryChange(null);
                                onResultViewModeChange("all");
                            }}
                        >
                            全部展示
                        </Button>
                        <Button size="small" type={resultViewMode === "category" ? "primary" : "text"} onClick={() => onResultViewModeChange("category")}>
                            分类展示
                        </Button>
                    </div>
                    <Button size="small" icon={<Plus className="size-3.5" />} onClick={resultViewMode === "category" ? () => setCreatingCategory(true) : onCreateSession}>
                        {resultViewMode === "category" ? "新建分类" : "新建"}
                    </Button>
                    <Button size="small" icon={<CheckSquare className="size-3.5" />} disabled={!visibleLogs.length} onClick={toggleVisibleLogs}>
                        {allVisibleLogsSelected ? "取消" : "全选"}
                    </Button>
                    <Button size="small" icon={<Download className="size-3.5" />} disabled={!selectedImages.length} onClick={() => void downloadSelectedImages()}>
                        下载
                    </Button>
                    <Button size="small" danger icon={<Trash2 className="size-3.5" />} disabled={!selectedLogIds.length} onClick={onDeleteSelected}>
                        删除
                    </Button>
                </div>
            </div>
            {shouldShowGrid ? (
                <div className="grid gap-3 sm:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
                    {results.map((result, index) =>
                        result.status === "success" && result.image ? (
                            <ResultImageCard key={result.id} result={result} image={result.image} index={index} onCopyPrompt={onCopyPrompt} onEdit={onEdit} onDownload={onDownload} onSaveAsset={onSaveAsset} syncing={syncingImageIds.includes(result.image.id)} onSync={(image) => onSyncResult(result.id, image, index)} />
                        ) : result.status === "failed" ? (
                            <FailedImageCard key={result.id} result={result} error={result.error || "生成失败"} onCopyPrompt={onCopyPrompt} onRetry={() => onRetry(result)} />
                        ) : (
                            <PendingImageCard key={result.id} result={result} now={now} onCopyPrompt={onCopyPrompt} />
                        ),
                    )}
                    {resultViewMode === "category" ? (
                        <>
                            {!activeCategoryId
                                ? categoryGroups.map(({ category, logs: categoryLogs }) => (
                                      <CategoryCard key={category.id} category={category} logs={categoryLogs} onRename={onRenameCategory} onDelete={onDeleteCategory} onOpen={() => onActiveCategoryChange(category.id)} />
                                  ))
                                : null}
                        </>
                    ) : null}
                    {visibleLogs.map((log, index) => (
                        <HistoryLogCard
                            key={log.id}
                            log={log}
                            categories={categories}
                            index={index}
                            selected={selected.has(log.id)}
                            active={activeLogId === log.id}
                            onSelectedChange={(checked) => onSelectedLogIdsChange(checked ? [...selectedLogIds, log.id] : selectedLogIds.filter((id) => id !== log.id))}
                            onDelete={() => onDeleteLog(log)}
                            onToggleCategory={(categoryId) => onToggleLogCategory(log, categoryId)}
                            onClearCategories={() => onClearLogCategories(log)}
                            onCreateCategory={onCreateCategory}
                            onPreview={() => onPreviewLog(log)}
                            onRetry={() => onRetryLog(log)}
                            onCopyPrompt={onCopyPrompt}
                            onEdit={onEdit}
                            onMaskEdit={(image) => onMaskEdit(log, image)}
                            onDownload={onDownload}
                            onSaveAsset={onSaveAsset}
                            syncing={syncingImageIds.includes(log.images.find((image) => Boolean(image.dataUrl))?.id || "")}
                            onSync={(image) => onSyncLog(log, image, index)}
                        />
                    ))}
                </div>
            ) : (
                <div className="flex min-h-[320px] flex-col items-center justify-center rounded-lg border border-dashed border-stone-300 text-center dark:border-stone-700 lg:min-h-[560px]">
                    <ImagePlus className="mb-4 size-11 text-stone-400" />
                    <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有生成图片" />
                </div>
            )}
            <Modal title="新建分类" open={creatingCategory} onCancel={() => setCreatingCategory(false)} onOk={() => void createCategory()} okText="创建" cancelText="取消" destroyOnHidden>
                <Input value={categoryName} autoFocus placeholder="输入分类名称" onChange={(event) => setCategoryName(event.target.value)} onPressEnter={() => void createCategory()} />
            </Modal>
        </div>
    );
}

function CategoryCard({
    category,
    logs,
    onRename,
    onDelete,
    onOpen,
}: {
    category: GenerationCategory;
    logs: GenerationLog[];
    onRename: (category: GenerationCategory, name: string) => void;
    onDelete: (category: GenerationCategory) => void;
    onOpen: () => void;
}) {
    const [editing, setEditing] = useState(false);
    const [name, setName] = useState(category.name);
    const images = logs.flatMap((log) => log.images).slice(0, 6);

    useEffect(() => {
        setName(category.name);
    }, [category.name]);

    const saveName = () => {
        const value = name.trim();
        if (!value) return;
        onRename(category, value);
        setEditing(false);
    };

    return (
        <div className="group relative min-h-[360px] overflow-hidden rounded-lg border border-stone-200 bg-stone-100/60 dark:border-stone-800 dark:bg-stone-900/60 sm:min-h-[420px]">
            <button type="button" className="absolute inset-0 z-0 text-left" onClick={onOpen} aria-label={`打开分类 ${category.name}`} />
            <div className="pointer-events-none absolute inset-0 overflow-hidden">
                {images.length ? (
                    <>
                        {images.map((image, index) => (
                            <img
                                key={`${image.id}-${index}`}
                                src={previewUrlFor(`image-result:${image.id}`, image.storageKey || image.dataUrl) || image.dataUrl}
                                alt=""
                                className={`${images.length === 1 ? "inset-0 size-full rounded-none border-0" : "h-[92%] w-[86%] rounded-lg border border-white/80 dark:border-stone-900"} absolute object-cover shadow-xl transition-transform duration-200 group-hover:scale-[1.02]`}
                                style={{
                                    left: images.length === 1 ? 0 : `${3 + index * 4}%`,
                                    top: images.length === 1 ? 0 : `${4 + index * 3}%`,
                                    transform: images.length === 1 ? "none" : `rotate(${(index - 2) * 4}deg)`,
                                    zIndex: index + 1,
                                }}
                            />
                        ))}
                    </>
                ) : (
                    <div className="flex size-full items-center justify-center text-sm text-stone-500">暂无图片</div>
                )}
            </div>
            <div className="absolute inset-x-0 bottom-0 z-10 bg-gradient-to-t from-black/80 via-black/45 to-transparent p-3 pt-10 text-white">
                {editing ? <Input value={name} autoFocus onChange={(event) => setName(event.target.value)} onPressEnter={saveName} onBlur={saveName} /> : <div className="truncate text-sm font-semibold">{category.name}</div>}
            </div>
            <div className="absolute right-1.5 top-1.5 z-10 flex gap-1">
                <Tag className="m-0 text-[10px]">{logs.length} 条</Tag>
                <Tag className="m-0 text-[10px]">{images.length} 图</Tag>
            </div>
            <div className="absolute bottom-2 right-2 z-20 flex gap-1">
                <Button title="改名" size="small" icon={<PenLine className="size-3.5" />} onClick={() => setEditing(true)} />
                <Button title="删除" size="small" danger icon={<Trash2 className="size-3.5" />} onClick={() => onDelete(category)} />
            </div>
        </div>
    );
}

function GenerationSettings({ config, model, updateConfig, openConfigDialog }: { config: AiConfig; model: string; updateConfig: UpdateAiConfig; openConfigDialog: (shouldPromptContinue?: boolean) => void }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];

    return (
        <div className="space-y-3">
            <section className="overflow-hidden rounded-lg border border-stone-200 bg-background dark:border-stone-800">
                <div className="px-3 py-2">
                    <span className="font-medium text-sm">模型</span>
                </div>
                <div className="border-t border-stone-200 p-3 dark:border-stone-800 space-y-2">
                    <ModelPicker config={config} value={model} capability="image" channelId={config.imageChannelId} workflowRef={config.imageWorkflowRef} onWorkflowChange={(value) => updateConfig("imageWorkflowRef", value)} onChange={(value, channelId) => { updateConfig("imageModel", value); if (channelId) updateConfig("imageChannelId", channelId); }} fullWidth onMissingConfig={() => openConfigDialog(false)} />
                    <div className="flex items-center justify-between gap-3 pt-1">
                        <div className="text-xs opacity-75">接口模式</div>
                        <Segmented
                            size="small"
                            className="canvas-config-mode !rounded-md !p-0.5"
                            value={config.apiMode}
                            onChange={(value) => updateConfig("apiMode", value as "images" | "responses" | "chat")}
                            options={[
                                { value: "images", label: "images" },
                                { value: "responses", label: "responses" },
                                { value: "chat", label: "chat" },
                            ]}
                        />
                    </div>
                </div>
            </section>
            <ImageSettingsPanel config={config} onConfigChange={(key, value) => updateConfig(key, value)} theme={theme} showTitle={false} className="space-y-3" maxCount={10} />
        </div>
    );
}

function ResultImageCard({
    result,
    image,
    index,
    onCopyPrompt,
    onEdit,
    onDownload,
    onSaveAsset,
    syncing,
    onSync,
}: {
    result: GenerationResult;
    image: GeneratedImage;
    index: number;
    onCopyPrompt: (text: string) => void | Promise<void>;
    onEdit: (image: GeneratedImage, index: number) => void;
    onDownload: (image: GeneratedImage, index: number) => void;
    onSaveAsset: (image: GeneratedImage, index: number) => void;
    syncing: boolean;
    onSync: (image: GeneratedImage) => void;
}) {
    return (
        <div className="overflow-hidden rounded-lg border border-stone-200 bg-background dark:border-stone-800">
            <div className="relative aspect-[4/3] bg-stone-100 dark:bg-stone-900">
                <div className="absolute right-1.5 top-1.5 z-10 flex gap-1">
                    {!image.storageKey?.startsWith("server:") ? <Tag className="m-0 text-[10px]" color="gold">临时URL</Tag> : null}
                    <Tag className="m-0 text-[10px]" color="blue">新生成</Tag>
                </div>
                <ReferenceThumbnailOverlay references={result.references} className="left-1.5 top-1.5" />
                <Image src={previewUrlFor(`image-result:${image.id}`, image.storageKey || image.dataUrl) || image.dataUrl} preview={{ src: image.dataUrl }} alt={`生成结果 ${index + 1}`} styles={{ root: { display: "block", width: "100%" } }} className="aspect-[4/3] object-cover" />
            </div>
            <TaskInfo result={result} onCopyPrompt={onCopyPrompt} />
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-2 border-t border-stone-200 px-2.5 py-2 dark:border-stone-800">
                <div className="flex min-w-0 flex-wrap gap-x-1.5 gap-y-1 text-[10px] text-stone-500 dark:text-stone-400">
                    <span>
                        {image.width}x{image.height}
                    </span>
                    <span>{formatBytes(image.bytes)}</span>
                    <span>{formatDuration(image.durationMs)}</span>
                </div>
                <div className="flex shrink-0 gap-1">
                    <Button size="small" title="同步到云端存储" icon={<CloudUpload className="size-3.5" />} loading={syncing} disabled={image.storageKey?.startsWith("server:")} onClick={() => onSync(image)} />
                    <Button size="small" icon={<FolderPlus className="size-3.5" />} onClick={() => void onSaveAsset(image, index)} />
                    <Button size="small" icon={<PenLine className="size-3.5" />} onClick={() => void onEdit(image, index)} />
                    <Button size="small" icon={<Download className="size-3.5" />} onClick={() => onDownload(image, index)} />
                </div>
            </div>
        </div>
    );
}

function PendingImageCard({ result, now, onCopyPrompt }: { result: GenerationResult; now: number; onCopyPrompt: (text: string) => void | Promise<void> }) {
    return (
        <div className="overflow-hidden rounded-lg border border-dashed border-stone-300 bg-stone-50 dark:border-stone-700 dark:bg-stone-900">
            <div className="relative aspect-[4/3]">
                <div
                    className="absolute inset-0 opacity-60"
                    style={{
                        backgroundImage: "radial-gradient(circle, rgba(120,113,108,0.35) 1.4px, transparent 1.6px)",
                        backgroundSize: "16px 16px",
                    }}
                />
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-sm text-stone-500 dark:text-stone-400">
                    <LoaderCircle className="size-6 animate-spin" />
                    <span>生成中</span>
                    <span className="rounded-full bg-white/80 px-2 py-1 text-xs text-stone-600 shadow-sm dark:bg-stone-950/70 dark:text-stone-300">{formatDuration(Math.max(0, now - result.createdAt))}</span>
                </div>
            </div>
            <TaskInfo result={{ ...result, durationMs: Math.max(0, now - result.createdAt) }} onCopyPrompt={onCopyPrompt} />
        </div>
    );
}

function FailedImageCard({ result, error, onCopyPrompt, onRetry }: { result: GenerationResult; error: string; onCopyPrompt: (text: string) => void | Promise<void>; onRetry: () => void }) {
    const [detailOpen, setDetailOpen] = useState(false);
    const detail = result.errorDetail || error;
    return (
        <div className="overflow-hidden rounded-lg border border-red-200 bg-red-50 dark:border-red-950 dark:bg-red-950/20">
            <div className="relative flex aspect-[4/3] flex-col items-center justify-center gap-3 p-5 text-center">
                <ReferenceThumbnailOverlay references={result.references} className="left-1.5 top-1.5" />
                <AlertCircle className="size-7 text-red-500" />
                <div className="text-sm font-medium text-red-600 dark:text-red-300">生成失败</div>
                <Typography.Paragraph ellipsis={{ rows: 4 }} className="!mb-0 !text-xs !text-red-500 dark:!text-red-300">
                    {error}
                </Typography.Paragraph>
            </div>
            <TaskInfo result={result} error={error} onCopyPrompt={onCopyPrompt} />
            <div className="flex justify-end gap-2 border-t border-red-200 p-3 dark:border-red-950">
                <Button size="small" onClick={() => setDetailOpen(true)}>
                    详情
                </Button>
                <Button size="small" danger onClick={onRetry}>
                    重试
                </Button>
            </div>
            <Modal title="失败详情" open={detailOpen} width={760} onCancel={() => setDetailOpen(false)} footer={null}>
                <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap rounded-md bg-stone-950 p-3 text-xs text-stone-100">{detail}</pre>
            </Modal>
        </div>
    );
}

function TaskInfo({ result, error, onCopyPrompt }: { result: GenerationResult; error?: string; onCopyPrompt: (text: string) => void | Promise<void> }) {
    const [expanded, setExpanded] = useState(false);

    return (
        <div className="space-y-2 border-t border-stone-200 px-3 py-2.5 text-xs text-stone-500 dark:border-stone-800 dark:text-stone-400">
            <div className="rounded-md bg-stone-50 p-2 dark:bg-stone-900">
                <div className={`${expanded ? "" : "line-clamp-2"} whitespace-pre-wrap text-stone-700 dark:text-stone-200`}>{result.prompt}</div>
                <div className="mt-2 flex justify-end gap-1">
                    <Button size="small" type="text" icon={<Copy className="size-3.5" />} onClick={() => void onCopyPrompt(result.prompt)}>
                        复制
                    </Button>
                    <Button size="small" type="text" icon={expanded ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />} onClick={() => setExpanded((value) => !value)}>
                        {expanded ? "收起" : "展开"}
                    </Button>
                </div>
            </div>
            <div className="flex flex-wrap gap-1.5">
                {result.workflowName ? (
                    <Tag className="m-0" color="cyan">
                        工作流 {result.workflowName}
                    </Tag>
                ) : null}
                <Tag className="m-0">{formatLogTime(result.createdAt)}</Tag>
                <Tag className="m-0">{result.model}</Tag>
                <Tag className="m-0">{result.config.apiMode === "chat" ? "Chat" : result.config.apiMode === "responses" ? "Responses" : "Images"}</Tag>
                <Tag className="m-0">{result.config.size || "auto"}</Tag>
                <Tag className="m-0">{result.config.quality || "auto"}</Tag>
                {result.config.apiMode !== "chat" && result.config.streamImages ? <Tag className="m-0">流式 {result.config.streamPartialImages || "1"}</Tag> : null}
                {result.durationMs ? <Tag className="m-0">{formatDuration(result.durationMs)}</Tag> : null}
            </div>
            {error ? <div className="rounded-md bg-red-100 px-2 py-1.5 text-red-600 dark:bg-red-950/40 dark:text-red-300">{error}</div> : null}
        </div>
    );
}

function HistoryLogCard({
    log,
    categories,
    index,
    selected,
    active,
    onSelectedChange,
    onDelete,
    onToggleCategory,
    onClearCategories,
    onCreateCategory,
    onPreview,
    onRetry,
    onCopyPrompt,
    onEdit,
    onMaskEdit,
    onDownload,
    onSaveAsset,
    syncing,
    onSync,
}: {
    log: GenerationLog;
    categories: GenerationCategory[];
    index: number;
    selected: boolean;
    active: boolean;
    onSelectedChange: (checked: boolean) => void;
    onDelete: () => void;
    onToggleCategory: (categoryId: string) => void;
    onClearCategories: () => void;
    onCreateCategory: (name: string) => Promise<GenerationCategory | null>;
    onPreview: () => void;
    onRetry: () => void;
    onCopyPrompt: (text: string) => void | Promise<void>;
    onEdit: (image: GeneratedImage, index: number) => void;
    onMaskEdit: (image: GeneratedImage) => void;
    onDownload: (image: GeneratedImage, index: number) => void;
    onSaveAsset: (image: GeneratedImage, index: number) => void;
    syncing: boolean;
    onSync: (image: GeneratedImage) => void;
}) {
    const displayImages = log.images.filter((image) => Boolean(image.dataUrl));
    const firstImage = displayImages[0];
    const [expanded, setExpanded] = useState(false);
    const [categoryOpen, setCategoryOpen] = useState(false);
    const [categoryName, setCategoryName] = useState("");
    const [detailOpen, setDetailOpen] = useState(false);
    const categoryMenuRef = useRef<HTMLDivElement>(null);
    const logCategories = categories.filter((category) => log.categoryIds.includes(category.id));
    const createCategory = async () => {
        const category = await onCreateCategory(categoryName);
        if (!category) return;
        setCategoryName("");
        onToggleCategory(category.id);
        setCategoryOpen(false);
    };
    const closeThen = (action: () => void) => {
        setCategoryOpen(false);
        action();
    };

    useEffect(() => {
        if (!categoryOpen) return;
        const closeOnOutsidePointer = (event: PointerEvent) => {
            if (!categoryMenuRef.current?.contains(event.target as Node)) setCategoryOpen(false);
        };
        document.addEventListener("pointerdown", closeOnOutsidePointer);
        return () => document.removeEventListener("pointerdown", closeOnOutsidePointer);
    }, [categoryOpen]);

    return (
        <div className={`overflow-hidden rounded-lg border bg-background dark:bg-stone-950 ${active ? "border-stone-900 dark:border-stone-100" : "border-stone-200 dark:border-stone-800"}`}>
            <div className="relative aspect-[4/3] bg-stone-100 dark:bg-stone-900">
                <div className="absolute left-1.5 top-1.5 z-10 flex items-center gap-1 rounded-md bg-white/85 px-1.5 py-1 shadow-sm dark:bg-stone-950/80">
                    <Checkbox checked={selected} onChange={(event) => onSelectedChange(event.target.checked)} />
                    {selected ? <Button size="small" danger type="text" icon={<Trash2 className="size-3.5" />} onClick={onDelete} /> : null}
                </div>
                <div className="absolute right-1.5 top-1.5 z-10 flex gap-1">
                    {firstImage && !firstImage.storageKey?.startsWith("server:") ? <Tag className="m-0 text-[10px]" color="gold">临时URL</Tag> : null}
                    <Tag className="m-0 text-[10px]" color={log.status === "生成中" ? "processing" : log.failCount ? "red" : "blue"}>
                        {log.status === "生成中" ? "生成中" : log.failCount ? `失败 ${log.failCount}` : "成功"}
                    </Tag>
                    <Tag className="m-0 text-[10px]">{log.imageCount} 张</Tag>
                </div>
                {firstImage ? (
                    <Image src={previewUrlFor(`image-result:${firstImage.id}`, firstImage.storageKey || firstImage.dataUrl) || firstImage.dataUrl} preview={{ src: firstImage.dataUrl }} alt={`历史结果 ${index + 1}`} styles={{ root: { display: "block", width: "100%" } }} className="aspect-[4/3] object-cover" />
                ) : (
                    <div className="flex size-full flex-col items-center justify-center gap-2 p-5 text-center text-sm text-red-500">
                        <AlertCircle className="size-7" />
                        <span>{log.errors[0] || "没有可显示的图片"}</span>
                    </div>
                )}
                {displayImages.length > 1 ? (
                    <div className="absolute bottom-1.5 left-1.5 right-1.5 flex gap-1 overflow-hidden">
                        {displayImages.slice(0, 4).map((image) => (
                            <img key={image.id} src={previewUrlFor(`image-result:${image.id}`, image.storageKey || image.dataUrl) || image.dataUrl} alt="" className="size-8 shrink-0 rounded border border-white/80 object-cover shadow-sm dark:border-stone-900/80" />
                        ))}
                    </div>
                ) : null}
                <ReferenceThumbnailOverlay references={log.references} className="bottom-1.5 right-1.5" />
            </div>
            <div className="space-y-2 border-t border-stone-200 p-2.5 text-xs dark:border-stone-800">
                <div className={`${expanded ? "" : "line-clamp-2"} whitespace-pre-wrap text-stone-700 dark:text-stone-200`}>{log.prompt}</div>
                <div className="flex items-center justify-end gap-1">
                    <Button size="small" type="text" icon={<Copy className="size-3.5" />} onClick={() => closeThen(() => void onCopyPrompt(log.prompt))}>
                        复制
                    </Button>
                    <Button size="small" type="text" icon={expanded ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />} onClick={() => closeThen(() => setExpanded((value) => !value))}>
                        {expanded ? "收起" : "展开"}
                    </Button>
                </div>
                <div className="flex flex-wrap gap-1">
                    {logCategories.length ? (
                        logCategories.map((category) => (
                            <Tag key={category.id} className="m-0 text-[10px]" color="purple">
                                {category.name}
                            </Tag>
                        ))
                    ) : (
                        <Tag className="m-0 text-[10px]">未分类</Tag>
                    )}
                    {log.workflowName ? (
                        <Tag className="m-0 text-[10px]" color="cyan">
                            工作流 {log.workflowName}
                        </Tag>
                    ) : null}
                    <Tag className="m-0 text-[10px]">{formatLogTime(log.createdAt)}</Tag>
                    <Tag className="m-0 text-[10px]">{log.model}</Tag>
                    <Tag className="m-0 text-[10px]">{log.config.apiMode === "chat" ? "Chat" : log.config.apiMode === "responses" ? "Responses" : "Images"}</Tag>
                    <Tag className="m-0 text-[10px]">{log.config.size || "auto"}</Tag>
                    <Tag className="m-0 text-[10px]">{log.config.quality || "auto"}</Tag>
                    {log.config.apiMode !== "chat" && log.config.streamImages ? <Tag className="m-0 text-[10px]">流式 {log.config.streamPartialImages || "1"}</Tag> : null}
                    <Tag className="m-0 text-[10px]">{formatDuration(log.durationMs)}</Tag>
                </div>
                {log.errors[0] ? (
                    <div className="flex items-start justify-between gap-2 rounded-md bg-red-100 px-2 py-1 text-red-600 dark:bg-red-950/40 dark:text-red-300">
                        <span className="line-clamp-2 min-w-0">{log.errors[0]}</span>
                        <Button size="small" type="text" className="!h-auto !p-0 text-xs" onClick={() => setDetailOpen(true)}>
                            详情
                        </Button>
                    </div>
                ) : null}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-2 border-t border-stone-200 px-2.5 py-2 dark:border-stone-800">
                <div ref={categoryMenuRef} className="relative flex flex-wrap gap-1 2xl:w-full 2xl:flex-nowrap 2xl:[&>.ant-btn]:!gap-1 2xl:[&>.ant-btn]:!px-1">
                    <Button size="small" onClick={() => closeThen(onPreview)}>
                        载入
                    </Button>
                    <Button size="small" icon={<RotateCcw className="size-3.5" />} onClick={() => closeThen(onRetry)}>
                        重试
                    </Button>
                    {firstImage ? (
                        <Button size="small" icon={<Brush className="size-3.5" />} onClick={() => closeThen(() => onMaskEdit(firstImage))}>
                            局部重绘
                        </Button>
                    ) : null}
                    <Button size="small" icon={<FolderPlus className="size-3.5" />} onClick={() => setCategoryOpen((value) => !value)}>
                        分类
                    </Button>
                    {categoryOpen ? (
                        <div className="absolute bottom-full left-0 z-20 mb-2 w-56 rounded-lg border border-stone-200 bg-background p-2 shadow-xl dark:border-stone-800 dark:bg-stone-950">
                            <div className="max-h-44 space-y-1 overflow-y-auto">
                                {categories.map((category) => (
                                    <label key={category.id} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-xs hover:bg-stone-100 dark:hover:bg-stone-900">
                                        <Checkbox checked={log.categoryIds.includes(category.id)} onChange={() => closeThen(() => onToggleCategory(category.id))} />
                                        <span className="truncate">{category.name}</span>
                                    </label>
                                ))}
                                {!categories.length ? <div className="px-2 py-3 text-center text-xs text-stone-500">暂无分类</div> : null}
                            </div>
                            <div className="mt-2 flex gap-1 border-t border-stone-200 pt-2 dark:border-stone-800">
                                <Input size="small" value={categoryName} placeholder="新分类" onChange={(event) => setCategoryName(event.target.value)} onPressEnter={() => void createCategory()} />
                                <Button size="small" icon={<Plus className="size-3.5" />} onClick={() => void createCategory()} />
                            </div>
                            <Button size="small" type="link" className="!mt-1 !h-auto !p-0 text-xs" onClick={() => closeThen(onClearCategories)}>
                                移至未分类
                            </Button>
                        </div>
                    ) : null}
                </div>
                {firstImage ? (
                    <div className="flex shrink-0 gap-1">
                        <Button size="small" title="同步到云端存储" icon={<CloudUpload className="size-3.5" />} loading={syncing} disabled={firstImage.storageKey?.startsWith("server:")} onClick={() => closeThen(() => onSync(firstImage))} />
                        <Button size="small" icon={<FolderPlus className="size-3.5" />} onClick={() => closeThen(() => void onSaveAsset(firstImage, index))} />
                        <Button size="small" icon={<PenLine className="size-3.5" />} onClick={() => closeThen(() => void onEdit(firstImage, index))} />
                        <Button size="small" icon={<Download className="size-3.5" />} onClick={() => closeThen(() => onDownload(firstImage, index))} />
                    </div>
                ) : null}
            </div>
            <Modal title="失败详情" open={detailOpen} width={760} onCancel={() => setDetailOpen(false)} footer={null}>
                <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap rounded-md bg-stone-950 p-3 text-xs text-stone-100">{log.errorDetails?.[0] || log.errors[0] || "没有详情"}</pre>
            </Modal>
        </div>
    );
}

function ReferenceThumbnailOverlay({ references, className = "" }: { references?: ReferenceImage[]; className?: string }) {
    const visibleReferences = (references || []).filter((item) => Boolean(item.dataUrl)).slice(0, 3);
    if (!visibleReferences.length) return null;
    return (
        <div className={`absolute z-10 flex items-center gap-1 rounded-md bg-black/55 p-1 shadow-sm backdrop-blur ${className}`}>
            {visibleReferences.map((item) => (
                <img key={item.id} src={item.dataUrl} alt={item.name} className="size-7 rounded border border-white/60 object-cover" />
            ))}
            {(references || []).length > visibleReferences.length ? <span className="px-1 text-[10px] text-white">+{(references || []).length - visibleReferences.length}</span> : null}
        </div>
    );
}

function createPendingResult(id: string, snapshot: RequestSnapshot): GenerationResult {
    return {
        id,
        status: "pending",
        createdAt: Date.now(),
        prompt: snapshot.text,
        model: snapshot.displayConfig.imageModel || snapshot.displayConfig.model,
        config: snapshot.displayConfig,
        references: snapshot.references,
    };
}

function isDisposableReferenceFile(reference: ReferenceImage) {
    const item = reference as ReferenceImage & { temporary?: boolean; source?: string };
    return item.temporary === true || item.source === "upload" || item.source === "clipboard";
}

function disposableLogStorageKeys(deletedLogs: GenerationLog[], remainingLogs: GenerationLog[]) {
    const keys = new Set<string>();
    for (const group of [deletedLogs, remainingLogs]) {
        const action = group === deletedLogs ? "add" : "delete";
        for (const log of group) {
            for (const file of log.images) if (file.storageKey) keys[action](file.storageKey);
            for (const ref of log.references) if (ref.storageKey && isDisposableReferenceFile(ref)) keys[action](ref.storageKey);
        }
    }
    return [...keys];
}

function createWorkflowResultId(taskId: string, index: number) {
    return `${taskId}:${index}`;
}

function updateResult(results: GenerationResult[], id: string, next: Partial<GenerationResult>) {
    return results.map((item) => (item.id === id ? { ...item, ...next } : item));
}

function updateResultByLogId(results: GenerationResult[], logId: string, next: Partial<GenerationResult>) {
    const keys = new Set(uniqueStrings([logId, ...imageTaskIdentityKeys(next.task)]));
    return results.map((item) => (imageResultIdentityKeys(item).some((key) => keys.has(key)) ? { ...item, ...next } : item));
}

function mergePendingLogResults(results: GenerationResult[], logs: GenerationLog[]) {
    const logKeys = logs.map(imageLogIdentityKeys);
    const updatedResults = results.map((result) => {
        const resultKeys = new Set(imageResultIdentityKeys(result));
        const log = logs[logKeys.findIndex((keys) => keys.some((key) => resultKeys.has(key)))];
        return log ? { ...result, id: log.id, taskLogId: log.id, task: log.task, progress: log.task?.progress ?? result.progress, durationMs: log.durationMs || result.durationMs, lastPolledAt: log.lastPolledAt || result.lastPolledAt } : result;
    });
    const existingIds = new Set(updatedResults.flatMap(imageResultIdentityKeys));
    const pendingResults = logs.filter((_, i) => !logKeys[i].some((key) => existingIds.has(key))).map((log) => createResultFromImageLog(log, "pending"));
    return dedupeGenerationResults([...pendingResults, ...updatedResults]).sort((a, b) => b.createdAt - a.createdAt);
}

function stringRecordValue(record: unknown, key: string) {
    if (!record || typeof record !== "object") return "";
    const value = (record as Record<string, unknown>)[key];
    return typeof value === "string" ? value.trim() : "";
}

function uniqueStrings(values: Array<string | undefined>) {
    const keys = new Set<string>();
    for (const value of values) {
        const key = value?.trim();
        if (key) keys.add(key);
    }
    return [...keys];
}

function imageTaskSourceId(task?: CanvasImageTask) {
    return stringRecordValue(task, "source_id") || stringRecordValue(task, "sourceId");
}

function imageTaskIdentityKeys(task?: CanvasImageTask) {
    if (!task) return [];
    return uniqueStrings([task?.id, imageTaskSourceId(task), stringRecordValue(task, "task_id"), stringRecordValue(task, "taskId"), stringRecordValue(task, "image_id"), stringRecordValue(task, "imageId"), stringRecordValue(task, "result_id"), stringRecordValue(task, "resultId")]);
}

function imageLogIdentityKeys(log: GenerationLog) {
    const taskKeys = (log.task?.image_urls?.length || 0) > 1
        ? []
        : imageTaskIdentityKeys(log.task);
    if (!log.images.length) return uniqueStrings([log.id, ...taskKeys]);
    return uniqueStrings([
        log.id,
        ...taskKeys,
        ...log.images.flatMap((image) => [image.id, image.storageKey]),
    ]);
}

function imageResultIdentityKeys(result: GenerationResult) {
    return uniqueStrings([result.id, result.taskLogId, ...imageTaskIdentityKeys(result.task), result.image?.id, result.image?.storageKey]);
}

function imageResultMatchesLog(result: GenerationResult, log: GenerationLog) {
    const keys = new Set(imageLogIdentityKeys(log));
    return imageResultIdentityKeys(result).some((key) => keys.has(key));
}

function generationLogRank(log: GenerationLog) {
    return (log.status === "成功" ? 1000 : log.status === "失败" ? 700 : 0) + log.images.length * 100 + log.successCount * 20 + log.failCount * 10 + (log.task ? 5 : 0) + (imageTaskSourceId(log.task) === log.id ? 8 : 0);
}

function preferGenerationLog(next: GenerationLog, current: GenerationLog) {
    const nextRank = generationLogRank(next);
    const currentRank = generationLogRank(current);
    if (nextRank !== currentRank) return nextRank > currentRank;
    const nextSourceId = imageTaskSourceId(next.task);
    const currentSourceId = imageTaskSourceId(current.task);
    if (next.id !== current.id && current.id && nextSourceId === current.id) return false;
    if (next.id !== current.id && next.id && currentSourceId === next.id) return true;
    return next.createdAt > current.createdAt;
}

function mergeLogIdentityData(primary: GenerationLog, duplicate: GenerationLog) {
    return {
        ...primary,
        task: primary.task || duplicate.task,
        lastPolledAt: primary.lastPolledAt || duplicate.lastPolledAt,
        images: primary.images.length ? primary.images : duplicate.images,
        thumbnails: primary.thumbnails.length ? primary.thumbnails : duplicate.thumbnails,
        successCount: primary.successCount || duplicate.successCount,
        imageCount: primary.imageCount || duplicate.imageCount,
        failCount: primary.failCount || duplicate.failCount,
        errors: primary.errors.length ? primary.errors : duplicate.errors,
        errorDetails: primary.errorDetails?.length ? primary.errorDetails : duplicate.errorDetails,
        providerWorkflowRef: primary.providerWorkflowRef || duplicate.providerWorkflowRef,
    };
}

const historyIndex = new WeakMap<GenerationLog[], {
    finished: GenerationLog[];
    finishedKeys: Pick<ReadonlyMap<string, number>, "has">;
    pending: number[];
}>();

function pendingImageLogs(logs: GenerationLog[]) {
    const rows = historyIndex.get(logs)?.pending.map((i) => logs[i]) ?? logs;
    return rows.filter((l) => l.status === "生成中" && l.task && !l.images.length);
}

function dedupeGenerationLogs(logs: GenerationLog[]) {
    const merged: GenerationLog[] = [];
    const byKey = new Map<string, number>();
    logs.forEach((log) => {
        const keys = imageLogIdentityKeys(log);
        const index = keys.map((key) => byKey.get(key)).find((value): value is number => value !== undefined);
        if (index === undefined) {
            merged.push(log);
            keys.forEach((key) => byKey.set(key, merged.length - 1));
            return;
        }
        const current = merged[index];
        const primary = preferGenerationLog(log, current) ? log : current;
        const duplicate = primary === log ? current : log;
        const nextLog = mergeLogIdentityData(primary, duplicate);
        merged[index] = nextLog;
        uniqueStrings([...imageLogIdentityKeys(current), ...imageLogIdentityKeys(log), ...imageLogIdentityKeys(nextLog)]).forEach((key) => byKey.set(key, index));
    });
    merged.sort((a, b) => b.createdAt - a.createdAt);
    // 合并过的记录可能仍共享标识，只有未发生合并时才能复用索引。
    if (merged.length === logs.length && merged.every((l) => l.id?.trim() && Number.isFinite(l.createdAt))) {
        const pending: number[] = [];
        const finished = merged.filter((l, i) => {
            if (l.status !== "生成中") return true;
            pending.push(i);
            for (const key of imageLogIdentityKeys(l)) byKey.delete(key);
            return false;
        });
        historyIndex.set(merged, { finished, finishedKeys: byKey, pending });
    }
    return merged;
}

function generationResultRank(result: GenerationResult) {
    return (result.status === "success" ? 1000 : result.status === "failed" ? 700 : 0) + (result.image ? 100 : 0) + (result.task ? 5 : 0) + (imageTaskSourceId(result.task) === result.id ? 8 : 0);
}

function dedupeGenerationResults(results: GenerationResult[]) {
    const merged: GenerationResult[] = [];
    const byKey = new Map<string, number>();
    results.forEach((result) => {
        const keys = imageResultIdentityKeys(result);
        const index = keys.map((key) => byKey.get(key)).find((value): value is number => value !== undefined);
        if (index === undefined) {
            merged.push(result);
            keys.forEach((key) => byKey.set(key, merged.length - 1));
            return;
        }
        const current = merged[index];
        const resultSourceId = imageTaskSourceId(result.task);
        const currentSourceId = imageTaskSourceId(current.task);
        const next = current.id && resultSourceId === current.id ? current : result.id && currentSourceId === result.id ? result : generationResultRank(result) >= generationResultRank(current) ? result : current;
        merged[index] = next;
        uniqueStrings([...imageResultIdentityKeys(current), ...imageResultIdentityKeys(result), ...imageResultIdentityKeys(next)]).forEach((key) => byKey.set(key, index));
    });
    return merged;
}

function createResultFromImageLog(log: GenerationLog, status: GenerationResult["status"]): GenerationResult {
    return {
        id: log.id,
        taskLogId: log.id,
        status,
        createdAt: log.createdAt,
        prompt: log.prompt,
        model: log.model,
        config: log.config,
        references: log.references,
        workflowId: log.workflowId,
        workflowName: log.workflowName,
        workflowInputs: log.workflowInputs,
        workflowTaskId: log.workflowTaskId || log.workflowId,
        providerWorkflowRef: log.providerWorkflowRef,
        task: log.task,
        progress: log.task?.progress,
        lastPolledAt: log.lastPolledAt,
    };
}

function imageLogTaskId(log: GenerationLog) {
    return log.task?.id || "";
}

function isRecoverableImageTask(task: CanvasImageTask) {
    return !isCompletedImageTask(task) && !isFailedImageTask(task);
}

function isCompletedImageTask(task: CanvasImageTask) {
    return Boolean(task.image_url || task.url) || ["completed", "complete", "done", "succeeded", "success"].includes((task.status || "").toLowerCase());
}

function isFailedImageTask(task: CanvasImageTask) {
    return ["failed", "fail", "error", "cancelled", "canceled"].includes((task.status || "").toLowerCase());
}

function mergeBackendImageTasks(logs: GenerationLog[], tasks: CanvasImageTask[], config: AiConfig) {
    const nextLogs = [...logs];
    const byKey = new Map<string, GenerationLog>();
    nextLogs.forEach((log) => imageLogIdentityKeys(log).forEach((key) => byKey.set(key, log)));
    tasks.forEach((task) => {
        const existing = imageTaskIdentityKeys(task).map((key) => byKey.get(key)).find(Boolean);
        if (existing) {
            const index = nextLogs.findIndex((log) => log.id === existing.id);
            if (index >= 0) {
                const providerWorkflowRef = existing.providerWorkflowRef || parseWorkflowRef(task.workflowRef);
                const nextLog = { ...existing, providerWorkflowRef, task, lastPolledAt: existing.lastPolledAt || Date.now() };
                nextLogs[index] = nextLog;
                imageLogIdentityKeys(nextLog).forEach((key) => byKey.set(key, nextLog));
            }
            return;
        }
        const sourceId = imageTaskSourceId(task);
        const startedAt = parseImageTaskTime(task.started_at ?? task.startedAt ?? task.created_at ?? task.createdAt) || Date.now();
        const providerWorkflowRef = parseWorkflowRef(task.workflowRef);
        const nextLog = buildLog({
            id: sourceId || task.id,
            prompt: task.prompt || "",
            model: task.model || config.imageModel || config.model,
            config: buildGenerationLogConfig({ ...config, model: task.model || config.imageModel || config.model, imageOutputFormat: "", count: "1" }),
            references: [],
            durationMs: 0,
            successCount: 0,
            failCount: 0,
            status: "生成中",
            images: [],
            errors: [],
            errorDetails: [],
            categoryIds: [],
            providerWorkflowRef,
            task,
            lastPolledAt: Date.now(),
            createdAt: startedAt,
            time: formatLogTime(startedAt),
        });
        nextLogs.unshift(nextLog);
        imageLogIdentityKeys(nextLog).forEach((key) => byKey.set(key, nextLog));
    });
    return dedupeGenerationLogs(nextLogs);
}

function imageLogsFromTask(log: GenerationLog, task: CanvasImageTask): GenerationLog[] {
    const urls = uniqueStrings(task.image_urls || []);
    if (urls.length <= 1) return [imageLogFromTask(log, task)];
    const parentTaskId = task.parent_task_id || task.id;

    return urls.map((url, index) => {
        const stored = task.imageStorage?.find((image) => image?.url === url);
        const nextLog = imageLogFromTask(
            {
                ...log,
                id: index === 0 ? log.id : `${log.id}:${index}`,
            },
            {
                ...task,
                id: index === 0 ? task.id : `${parentTaskId}:${index}`,
                parent_task_id: parentTaskId,
                url,
                image_url: url,
                storageKey: stored?.storageKey,
                bytes: stored?.bytes || 0,
                mimeType: stored?.mimeType || task.mimeType,
            },
        );

        return {
            ...nextLog,
            images: nextLog.images.map((image) => ({
                ...image,
                id: index === 0 ? task.id : `${parentTaskId}:${index}`,
            })),
        };
    });
}

function imageLogFromTask(log: GenerationLog, task: CanvasImageTask): GenerationLog {
    const startedAt = parseImageTaskTime(task.started_at ?? task.startedAt ?? task.created_at ?? task.createdAt) || log.createdAt;
    const durationMs = Date.now() - startedAt;
    if (isFailedImageTask(task)) {
        const message = task.error?.message || task.error_detail || "图片生成失败";
        return { ...log, task, status: "失败", durationMs, failCount: 1, errors: [message], errorDetails: [task.error_detail || message], lastPolledAt: Date.now() };
    }
    if (isCompletedImageTask(task)) {
        const url = task.image_url || task.url || "";
        if (!url) {
            return { ...log, task, status: "失败", durationMs, failCount: 1, errors: ["图片生成完成但没有返回图片地址"], errorDetails: [JSON.stringify(task, null, 2)], lastPolledAt: Date.now() };
        }
        const stored = task.imageStorage?.find((image) => image?.url === url);
        const image: GeneratedImage = { id: task.id, dataUrl: url, storageKey: task.storageKey, durationMs, width: stored?.width || task.width || 0, height: stored?.height || task.height || 0, bytes: task.bytes || 0, mimeType: task.mimeType || stored?.mimeType };
        return { ...log, task, status: "成功", durationMs, successCount: 1, failCount: 0, imageCount: 1, images: [image], thumbnails: [url], errors: [], errorDetails: [], lastPolledAt: Date.now() };
    }
    return { ...log, task, durationMs, lastPolledAt: Date.now() };
}

function parseImageTaskTime(value: unknown) {
    if (typeof value === "number") return value > 100000000000 ? value : value * 1000;
    if (typeof value !== "string" || !value.trim()) return 0;
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric > 100000000000 ? numeric : numeric * 1000;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
}

function errorMessage(error: unknown) {
    return error instanceof Error ? error.message : "生成失败";
}

function errorDetail(error: unknown) {
    if (error instanceof ImageRequestError && error.detail) return error.detail;
    if (error instanceof Error) return error.stack || error.message;
    try {
        return JSON.stringify(error, null, 2);
    } catch {
        return String(error || "生成失败");
    }
}

async function readStoredLogs() {
    if (typeof window === "undefined") return [];
    try {
        const values: GenerationLog[] = [];
        await readyGenerationHistory();
        const { token, user } = useUserStore.getState();
        const owner = token ? user?.id : "guest";
        if (!owner) return [];
        await logStore.iterate<GenerationLog, void>((value) => {
            if (value.localOwner !== owner) return;
            values.push(value);
        });
        const logs = await Promise.all(values.map(normalizeLog));
        return dedupeGenerationLogs(logs);
    } catch {
        return [];
    }
}

async function readStoredCategories() {
    if (typeof window === "undefined") return [];
    try {
        await readyGenerationHistory();
        const { token, user } = useUserStore.getState();
        const owner = token ? user?.id : "guest";
        if (!owner) return [];
        const value = await categoryStore.getItem<GenerationCategory[]>(`${CATEGORY_STORE_KEY}:${owner}`);
        return Array.isArray(value) ? value.filter((item) => item.id && item.name).sort((a, b) => a.createdAt - b.createdAt) : [];
    } catch {
        return [];
    }
}

async function replaceStoredImageHistory(logs: GenerationLog[], deleted: Set<string>, previous: GenerationLog[]) {
    if (typeof window === "undefined") return;
    const { token, user } = useUserStore.getState();
    const owner = token ? user?.id : "guest";
    if (!owner) return;
    const serialized = logs.map((log) => serializeLog({ ...log, localOwner: owner }));
    const keepIds = new Set(logs.map(log => log.id));
    const dropIds = new Set(previous.filter((log) => !keepIds.has(log.id)).map((log) => log.id));
    const existing = new Map<string, string>();
    const usedPreviews = new Set(logs.flatMap((log) => log.images.map((image) => `image-result:${image.id}`)));
    await logStore.iterate<GenerationLog, void>((value, key) => {
        if (value.localOwner === owner) existing.set(key, JSON.stringify(value));
        if (!dropIds.has(key)) value.images?.forEach((image) => usedPreviews.add(`image-result:${image.id}`));
    });
    await Promise.all([
        ...serialized.flatMap((log) => deleted.has(log.id) || existing.get(log.id) === JSON.stringify(log) ? [] : [logStore.setItem(log.id, log)]),
        ...[...dropIds].map((id) => logStore.removeItem(id)),
    ]);
    if (useUserStore.getState().token === token) await deleteUnusedImagePreviews("image-result:", usedPreviews);
}

function withWorkflowLogCategories(logs: GenerationLog[], categories: GenerationCategory[]) {
    const byName = new Map(categories.map((category) => [category.name, category]));
    const byId = new Map(categories.map((category) => [category.id, category]));
    let nextCategories = categories;
    let categoriesChanged = false;
    let logsChanged = false;
    const ensureCategory = (name: string, preferredId?: string) => {
        const trimmed = name.trim();
        if (!trimmed) return null;
        const existing = byName.get(trimmed);
        if (existing) return existing;
        const id = preferredId && !byId.has(preferredId) ? preferredId : nanoid();
        const category = { id, name: trimmed, createdAt: Date.now() };
        if (!categoriesChanged) nextCategories = [...categories];
        categoriesChanged = true;
        nextCategories.push(category);
        byName.set(trimmed, category);
        byId.set(id, category);
        return category;
    };
    const nextLogs = logs.map((log) => {
        const workflowName = log.workflowName?.trim();
        if (!workflowName) return log;
        const missingCategoryId = log.categoryIds.find((id) => !byId.has(id));
        if (!missingCategoryId) return log;
        const category = ensureCategory(workflowName, missingCategoryId);
        if (!category || log.categoryIds.includes(category.id)) return log;
        logsChanged = true;
        return { ...log, categoryIds: [...log.categoryIds, category.id] };
    });
    return { logs: logsChanged ? nextLogs : logs, categories: categoriesChanged ? nextCategories : categories };
}

function hasInlineImageData(log: Partial<GenerationLog>) {
    return log.images?.some((image) => !image.storageKey && /^data:/i.test(image.dataUrl)) ?? false;
}

function isClientImageTaskId(value?: string) {
    return typeof value === "string" && value.startsWith("client_image_task_");
}

function isLocalOnlyImageLog(log: GenerationLog) {
    if (isClientImageTaskId(log.task?.id) && !log.task?.source && !log.task?.source_id) return true;
    if (log.config.channelMode === "remote" || log.task) return false;
    return log.status !== "成功" || log.images.length > 0;
}

function shouldPreserveLocalImageLogDuringRemoteMerge(log: GenerationLog, remoteKeys: Set<string>) {
    if (!isLocalOnlyImageLog(log) && !(log.status === "生成中" && !log.images.length) && !hasInlineImageData(log) &&
        !(log.status === "成功" && log.images.some(i => i.storageKey && i.dataUrl?.startsWith("blob:")))) return false;
    const keys = imageLogIdentityKeys(log);
    return !keys.length || !keys.some((key) => remoteKeys.has(key));
}

async function mergeGenerationLogs(remoteLogs: GenerationLog[], localLogs: GenerationLog[]) {
    const normalizedRemote = await Promise.all(remoteLogs.map(normalizeLog));
    const remoteKeys = new Set(normalizedRemote.flatMap(imageLogIdentityKeys));
    const candidateLocal = localLogs.filter((log) => { const keys = imageLogIdentityKeys(log); return !keys.length || !keys.some((key) => remoteKeys.has(key)); });
    const normalizedLocal = candidateLocal.length ? await Promise.all(candidateLocal.map(normalizeLog)) : [];
    const preservedLocal = normalizedLocal.filter((log) => shouldPreserveLocalImageLogDuringRemoteMerge(log, remoteKeys));
    return dedupeGenerationLogs([...normalizedRemote, ...preservedLocal]);
}

async function normalizeLog(log: Partial<GenerationLog>): Promise<GenerationLog> {
    const resolve = async <T extends { storageKey?: string; dataUrl: string }>(item: T) =>
        ({ ...item, dataUrl: await resolveImageUrl(item.storageKey, item.dataUrl) });
    const [references, images] = await Promise.all([
        Promise.all((log.references || []).map(resolve)),
        Promise.all((log.images || []).map(resolve)),
    ]);
    const visibleImages = images.filter((image) => Boolean(image.dataUrl));
    if (!visibleImages.length && log.status === "成功") {
        const taskImageUrl = log.task?.image_url || log.task?.url || "";
        const dataUrl = await resolveImageUrl(log.task?.storageKey, taskImageUrl);
        if (dataUrl) {
            visibleImages.push({
                id: log.task?.id || log.id || nanoid(),
                dataUrl,
                storageKey: log.task?.storageKey,
                durationMs: log.durationMs || 0,
                width: log.task?.width || 0,
                height: log.task?.height || 0,
                bytes: log.task?.bytes || 0,
                mimeType: log.task?.mimeType,
            });
        }
    }
    await Promise.all(
        visibleImages.map((image) =>
            ensureImagePreview(`image-result:${image.id}`, image.dataUrl, image.storageKey, image.storageKey || image.dataUrl, true),
        ),
    );
    const config = normalizeLogConfig(log);
    return {
        id: log.id || nanoid(),
        localOwner: log.localOwner,
        createdAt: log.createdAt || Date.now(),
        title: log.title || log.model || "未命名",
        prompt: log.prompt || log.title || "",
        time: log.time || new Date().toLocaleString("zh-CN", { hour12: false }),
        model: log.model || config.imageModel || "",
        config,
        references,
        durationMs: log.durationMs || 0,
        successCount: log.successCount ?? log.imageCount ?? 0,
        failCount: log.failCount || 0,
        imageCount: log.imageCount || log.successCount || 0,
        size: log.size || config.size || "",
        quality: log.quality || config.quality || "",
        status: log.status || "成功",
        images: visibleImages,
        thumbnails: visibleImages.map((image) => image.dataUrl),
        errors: log.errors || [],
        errorDetails: log.errorDetails || [],
        categoryIds: Array.isArray(log.categoryIds) ? log.categoryIds : [],
        workflowId: log.workflowId,
        workflowName: log.workflowName,
        workflowInputs: log.workflowInputs,
        workflowTaskId: log.workflowTaskId,
        providerWorkflowRef: log.providerWorkflowRef,
        task: log.task,
        lastPolledAt: log.lastPolledAt,
    };
}

function serializeLog(log: GenerationLog): GenerationLog {
    return {
        ...log, localOwner: log.localOwner || (useUserStore.getState().token ? (useUserStore.getState().user?.id || "") : "guest"),
        references: log.references.map((item) => ({ ...item, dataUrl: persistableImageUrl(item.dataUrl, item.storageKey) })),
        images: log.images.map((image) => ({ ...image, dataUrl: image.storageKey ? "" : image.dataUrl })),
        thumbnails: log.images.map((image) => persistableImageUrl(image.dataUrl, image.storageKey)),
    };
}

function persistableImageUrl(dataUrl?: string, storageKey?: string) {
    return storageKey || /^data:/i.test(dataUrl || "") ? "" : dataUrl || "";
}

function normalizeLogConfig(log: Partial<GenerationLog>): GenerationLogConfig {
    const taskChannelId = imageTaskChannelId(log.task);
    return {
        channelMode: log.config?.channelMode || "local",
        model: log.config?.model || log.model || "",
        imageModel: log.config?.imageModel || log.model || "",
        activeChannelId: taskChannelId || log.config?.activeChannelId || log.config?.imageChannelId || "",
        imageChannelId: taskChannelId || log.config?.imageChannelId || log.config?.activeChannelId || "",
        quality: log.config?.quality || log.quality || "",
        imageOutputFormat: log.config?.imageOutputFormat || "",
        size: log.config?.size || log.size || "",
        count: log.config?.count || String(log.imageCount || log.successCount || 1),
        apiMode: log.config?.apiMode || "images",
        streamImages: typeof log.config?.streamImages === "string" ? log.config.streamImages : log.config?.streamImages ? "1" : "",
        streamPartialImages: typeof log.config?.streamPartialImages === "string" ? log.config.streamPartialImages : "1",
        responseFormatB64Json: typeof log.config?.responseFormatB64Json === "string" ? log.config.responseFormatB64Json : log.config?.responseFormatB64Json === false ? "" : "1",
        codexCli: typeof log.config?.codexCli === "string" ? log.config.codexCli : log.config?.codexCli ? "1" : "",
    };
}

function imageTaskChannelId(task?: CanvasImageTask | null) {
    return task?.userChannelId || task?.channelId || "";
}

function resolveImageChannelId(config: AiConfig, model: string, ...preferredIds: Array<string | undefined>) {
    const channels = config.channelMode === "remote"
        ? config.publicChannels.map((channel) => ({ id: channel.id || "", models: channel.models || [] }))
        : normalizeLocalChannels(config).map((channel) => ({ id: channel.id, models: channel.models }));
    for (const id of preferredIds) {
        const channelId = (id || "").trim();
        if (channelId && channels.some((channel) => channel.id === channelId && channel.models.includes(model))) return channelId;
    }
    return channels.find((channel) => channel.models.includes(model))?.id || "";
}

function buildGenerationLogConfig(config: AiConfig): GenerationLogConfig {
    return {
        channelMode: config.channelMode,
        model: config.model,
        imageModel: config.imageModel,
        activeChannelId: config.imageChannelId || config.activeChannelId,
        imageChannelId: config.imageChannelId,
        quality: config.quality,
        imageOutputFormat: config.imageOutputFormat || "",
        size: config.size,
        count: config.count,
        apiMode: config.apiMode,
        streamImages: config.streamImages,
        streamPartialImages: config.streamPartialImages,
        responseFormatB64Json: config.responseFormatB64Json,
        codexCli: config.codexCli,
    };
}

function defaultWorkflowButtonPosition() {
    if (typeof window === "undefined") return { x: 24, y: 320 };
    return { x: Math.max(16, window.innerWidth - 132), y: Math.max(96, Math.round(window.innerHeight / 2)) };
}

function clampWorkflowButtonPosition(position: { x?: number; y?: number }) {
    if (typeof window === "undefined") return { x: Number(position.x) || 24, y: Number(position.y) || 320 };
    return {
        x: Math.min(Math.max(12, Number(position.x) || 12), Math.max(12, window.innerWidth - 120)),
        y: Math.min(Math.max(72, Number(position.y) || 72), Math.max(72, window.innerHeight - 64)),
    };
}

function buildLog({
    id,
    prompt,
    model,
    config,
    references,
    durationMs,
    successCount,
    failCount,
    status,
    images,
    errors,
    errorDetails,
    categoryIds,
    workflowId,
    workflowName,
    workflowInputs,
    providerWorkflowRef,
    task,
    lastPolledAt,
    createdAt,
    time,
}: {
    id?: string;
    prompt: string;
    model: string;
    config: GenerationLogConfig;
    references: ReferenceImage[];
    durationMs: number;
    successCount: number;
    failCount: number;
    status: GenerationLog["status"];
    images: GeneratedImage[];
    errors: string[];
    errorDetails?: string[];
    categoryIds?: string[];
    workflowId?: string;
    workflowName?: string;
    workflowInputs?: Record<string, unknown>;
    providerWorkflowRef?: WorkflowRef;
    task?: CanvasImageTask;
    lastPolledAt?: number;
    createdAt?: number;
    time?: string;
}): GenerationLog {
    const logConfig = config;
    const logCreatedAt = createdAt || Date.now();
    return {
        id: id || nanoid(),
        localOwner: useUserStore.getState().token ? (useUserStore.getState().user?.id || "") : "guest",
        createdAt: logCreatedAt,
        title: prompt.slice(0, 12) || "未命名",
        prompt,
        time: time || formatLogTime(logCreatedAt),
        model,
        config: logConfig,
        references,
        durationMs,
        successCount,
        failCount,
        imageCount: status === "生成中" ? 0 : Number(logConfig.count) || successCount,
        size: logConfig.size,
        quality: logConfig.quality,
        status,
        images,
        thumbnails: images.map((image) => image.dataUrl),
        errors,
        errorDetails,
        categoryIds: categoryIds || [],
        workflowId,
        workflowName,
        workflowInputs,
        providerWorkflowRef,
        task,
        lastPolledAt,
    };
}

function formatLogTime(value: number) {
    return new Date(value).toLocaleString("zh-CN", { hour12: false });
}

















