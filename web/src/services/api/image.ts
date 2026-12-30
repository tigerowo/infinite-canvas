import axios from "axios";
import { executeParameterTranslation, findParameterTranslation, normalizeTranslationAspectRatio, translationBody, translationHeaders, type TranslationInput } from "./channel-parameter-translation";

import { isMiniMaxChannel, miniMaxModels } from "@/lib/minimax-video";
import { dataUrlToFile, detectedImageMime, imageMime } from "@/lib/image-utils";
import { aspectOptions } from "@/components/image-settings-panel";
import { isMimoChannel, mimoModels } from "@/lib/mimo-tts";
import { isMiniMaxOfficialBaseUrl, miniMaxImageModels, modelChannelAttributionHeaders, modelChannelDefaultBaseUrls } from "@/lib/model-channel";
import { dataUrlToGeminiInlineData, geminiActionUrl, geminiDirectHeaders, geminiErrorMessage, isGeminiConfig, normalizeGeminiBaseUrl } from "@/lib/gemini";
import { autoSyncImage, imageToDataUrl, isLocalNetworkHost, resolveImageUrl, type UploadedImage } from "@/services/image-storage";
import { buildApiUrl, channelIdForActiveModel, channelProtocolForConfig, directAIProviderForConfig, localChannelForActiveModel, type AiConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import { getStorageObjectInfo } from "./storage";
import { fetchAutoDLWorkflows } from "./autodl";
import { tokenDanceRecoveryMessage } from "./protocols/tokendance";
import type { ReferenceImage } from "@/types/image";
import { nanoid } from "nanoid";

export type ChatCompletionMessage = {
    role: "system" | "user" | "assistant";
    content: string | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>;
};

type ImageApiResponse = {
    output_format?: string;
    data?: Array<Record<string, unknown>>;
    error?: { message?: string };
    code?: number;
    msg?: string;
};

type ResponsesApiResponse = {
    output?: Array<Record<string, unknown>>;
    error?: { message?: string };
    code?: number;
    msg?: string;
};

type ChatImagesApiResponse = {
    choices?: Array<{ message?: { images?: Array<{ image_url?: { url?: string } }> } }>;
    error?: { message?: string };
    code?: number;
    msg?: string;
};

type GeneratedImage = { id: string; dataUrl: string; seed?: number } & Partial<UploadedImage>;
export type CanvasImageTask = {
    id: string;
    parent_task_id?: string;
    object?: string;
    source?: string;
    source_id?: string;
    node_id?: string;
    channelId?: string;
    userChannelId?: string;
    channelName?: string;
    workflowRef?: string;
    model?: string;
    prompt?: string;
    status: "queued" | "processing" | "completed" | "failed" | string;
    progress?: number;
    url?: string;
    image_url?: string;
    image_urls?: string[];
    imageStorage?: Array<UploadedImage | null>;
    storageKey?: string;
    width?: number;
    height?: number;
    mimeType?: string;
    bytes?: number;
    started_at?: string;
    startedAt?: string;
    created_at?: string;
    createdAt?: string;
    completed_at?: string;
    error?: { message?: string };
    error_detail?: string;
};
export type CanvasImageTaskOptions = { nodeId?: string; source?: "canvas" | "image-workbench" | "workflow"; sourceId?: string; clientTaskId?: string; signal?: AbortSignal; onServerTask?: () => void };

type ParsedImageResponse = {
    images: GeneratedImage[];
    responseBody: string;
};

export class ImageRequestError extends Error {
    detail?: string;

    constructor(message: string, detail?: unknown) {
        super(message);
        this.name = "ImageRequestError";
        this.detail = formatErrorDetail(detail);
    }
}

type ImageRequestParams = {
    n: number;
    quality: string;
    size?: string;
    timeoutSeconds: number;
    streamPartialImages: number;
    signal?: AbortSignal;
};

const QUALITY_BASE: Record<string, number> = {
    low: 1024,
    medium: 2048,
    high: 2880,
    standard: 1024,
    hd: 2048,
};
const QUALITY_ALIASES: Record<string, string> = {
    "1k": "low",
    "2k": "medium",
    "4k": "high",
};
const MINIMAX_IMAGE_AREAS: Record<string, string> = { low: "1K", standard: "1K", medium: "2K", hd: "2K", high: "4K" };
const IMAGE_MIME = "";
const IMAGE_REQUEST_TIMEOUT_SECONDS = 600;
const PROMPT_REWRITE_GUARD_PREFIX = "Use the following text as the complete prompt. Do not rewrite it:";

function normalizeQuality(quality: string) {
    const value = quality.trim().toLowerCase();
    if (!value || value === "auto") return "auto";
    const normalized = QUALITY_ALIASES[value] || value;
    return QUALITY_BASE[normalized] ? normalized : "auto";
}

function normalizeBoundedInteger(value: string | number, fallback: number, min: number, max: number) {
    const number = Math.floor(Math.abs(Number(value)));
    if (!Number.isFinite(number) || number < min) return fallback;
    return Math.max(min, Math.min(max, number));
}

function greatestCommonDivisor(a: number, b: number) {
    a = Math.round(a);
    b = Math.round(b);
    while (b) {
        const remainder = a % b;
        a = b;
        b = remainder;
    }
    return a;
}

function resolveSize(quality: string, ratio: string, basePixels = QUALITY_BASE[quality]): string | undefined {
    if (!basePixels || ratio === "auto" || !ratio) return undefined;
    if (basePixels === QUALITY_BASE.low) {
        const preset = aspectOptions.find((item) => item.value === ratio && item.width > 0 && item.height > 0);
        if (preset) return `${preset.width}x${preset.height}`;
    }

    const parts = ratio.split(":");
    if (parts.length !== 2) return undefined;
    const w = Number(parts[0]);
    const h = Number(parts[1]);
    if (!w || !h) return undefined;

    const a = greatestCommonDivisor(w, h);

    const unit = Math.round(Math.sqrt((basePixels * basePixels) / ((w / a) * (h / a))) / 16) * 16;
    return `${(w / a) * unit}x${(h / a) * unit}`;
}

function resolveRequestSize(quality: string | undefined, size: string) {
    const value = size.trim();
    if (!value || value === "auto") return undefined;
    if (/^\d+x\d+$/.test(value)) return value;
    // 用户只选了宽高比时,即使 quality=auto 也要折算成具体像素尺寸,避免 "1:1" 这种非法值发到 API。
    return resolveSize(quality && QUALITY_BASE[quality] ? quality : "low", value);
}

function createImageRequestParams(config: AiConfig): ImageRequestParams {
    const normalizedQuality = normalizeQuality(config.quality);
    const zhipu = isZhipuImageModel(config.model);
    const quality = zhipu ? normalizeZhipuImageQuality(config.model, normalizedQuality) : normalizedQuality;
    return {
        n: normalizeBoundedInteger(config.count, 1, 1, 15),
        quality,
        size: resolveRequestSize(quality, config.size),
        timeoutSeconds: IMAGE_REQUEST_TIMEOUT_SECONDS,
        streamPartialImages: normalizeBoundedInteger(config.streamPartialImages, 1, 0, 3),
    };
}

function isGrokImageModel(model: string) {
    return model.trim().toLowerCase().startsWith("grok-imagine-image");
}

function isGrok2APIImageConfig(config: AiConfig) {
    return channelProtocolForConfig(config) === "grok2api" && isGrokImageModel(config.model);
}

function isZhipuImageModel(model: string) {
    const value = model.trim().toLowerCase();
    return value === "glm-image" || value.startsWith("cogview-");
}

function normalizeZhipuImageQuality(model: string, quality: string) {
    if (model.trim().toLowerCase() === "glm-image") return "hd";
    if (quality === "auto") return quality;
    return quality === "high" || quality === "hd" ? "hd" : "standard";
}

function applyImageGenerationParams(body: Record<string, unknown>, config: AiConfig, params: ImageRequestParams, operation: "generation" | "edit" = "generation") {
    const model = config.model.trim().toLowerCase();
    const zhipu = isZhipuImageModel(model);
    if (zhipu) {
        if (params.size) body.size = params.size;
        if (params.quality !== "auto") body.quality = params.quality;
        return;
    }

    const grok = isGrok2APIImageConfig(config) && (operation === "edit" || !model.includes("edit"));
    if (grok) {
        const size = config.size.trim().toLowerCase();
        if (size && size !== "auto") {
            const match = size.match(/^(\d+)x(\d+)$/);
            if (match) {
                const width = Number(match[1]);
                const height = Number(match[2]);
                const divisor = greatestCommonDivisor(width, height);
                body.aspect_ratio = `${width / divisor}:${height / divisor}`;
            } else {
                body.aspect_ratio = size;
            }
        }
        if (params.quality !== "auto") {
            body.resolution = operation === "edit" && model.includes("edit") ? "1k" : QUALITY_BASE[params.quality] > 1024 ? "2k" : "1k";
        }
        return;
    }

    if (params.size) body.size = params.size;
    else if (model === "mai-image-2.6" && config.size === "auto" && channelProtocolForConfig(config) === "apimart") body.size = "auto";
    if (config.imageOutputFormat) body.output_format = config.imageOutputFormat;
    if (params.quality && !config.codexCli) body.quality = params.quality;
}

function applyImageGenerationOptions(body: Record<string, unknown>, config: AiConfig, params: ImageRequestParams) {
    if (isZhipuImageModel(config.model)) return;
    if (params.n > 1) body.n = params.n;
    if (config.responseFormatB64Json) body.response_format = "b64_json";
    if (config.streamImages) {
        body.stream = true;
        body.partial_images = params.streamPartialImages;
    }
}

function assertImageReferencesSupported(model: string, references: ReferenceImage[]) {
    if (references.length && isZhipuImageModel(model)) throw new ImageRequestError("智谱 GLM-Image 和 CogView 仅支持文生图");
}

function normalizeBase64Image(value: string, fallbackMime: string) {
    if (/^(?:data:|https?:\/\/)/i.test(value)) return value;
    let type = imageMime(fallbackMime);
    if (!type) {
        const base64 = value.replace(/\s/g, "");
        const head = atob(base64.slice(0, 64));
        const xml = /^\s*(?:<|$)/.test(head) || head.startsWith("\xEF\xBB\xBF");
        const bytes = Uint8Array.from(xml ? atob(base64) : head, (ch) => ch.charCodeAt(0));
        type = detectedImageMime(bytes);
    }
    return "data:" + (type || "application/octet-stream") + ";base64," + value;
}

function resolveImageDataUrl(item: Record<string, unknown>, mime: string) {
    if (typeof item.b64_json === "string" && item.b64_json) {
        return normalizeBase64Image(item.b64_json, mime);
    }
    if (typeof item.url === "string" && item.url) {
        return item.url;
    }
    return null;
}

function parseImagePayload(payload: ImageApiResponse, mime: string): GeneratedImage[] {
    if (typeof payload.code === "number" && payload.code !== 0) {
        throw new ImageRequestError(payload.msg || "请求失败", payload);
    }
    const images =
        payload.data
            ?.flatMap((item) => {
                const mimeType = imageMime(item.mime_type) || imageMime(item.media_type) || imageMime(item.output_format) || imageMime(payload.output_format);
                const dataUrl = resolveImageDataUrl(item, mimeType || mime);
                return dataUrl ? [{ id: nanoid(), dataUrl, mimeType: mimeType || imageMime(dataUrl) }] : [];
            }) || [];

    if (images.length === 0) {
        throw new ImageRequestError("接口没有返回图片", payload);
    }

    return images;
}

function parseChatImagesPayload(payload: ChatImagesApiResponse): GeneratedImage[] {
    if (typeof payload.code === "number" && payload.code !== 0) throw new ImageRequestError(payload.msg || "请求失败", payload);
    if (payload.error?.message) throw new ImageRequestError(payload.error.message, payload);
    const images = payload.choices
        ?.flatMap((choice) => choice.message?.images || [])
        .map((item) => item.image_url?.url || "")
        .filter(Boolean)
        .map((dataUrl) => ({ id: nanoid(), dataUrl })) || [];
    if (!images.length) throw new ImageRequestError("Chat Completions 没有返回图片", payload);
    return images;
}

function getStringRecordValue(record: Record<string, unknown>, key: string) {
    const value = record[key];
    return typeof value === "string" && value.trim() ? value.trim() : "";
}

function collectResponsesImageStrings(value: unknown, depth = 0): string[] {
    if (depth > 5 || value == null) return [];
    if (typeof value === "string") return value.trim() ? [value.trim()] : [];
    if (Array.isArray(value)) return value.flatMap((item) => collectResponsesImageStrings(item, depth + 1));
    if (typeof value !== "object") return [];
    const record = value as Record<string, unknown>;
    return ["result", "b64_json", "base64", "image", "image_data", "data"].flatMap((key) => collectResponsesImageStrings(record[key], depth + 1));
}

function getResponsesImageResultBase64(result: unknown) {
    return collectResponsesImageStrings(result)[0] || "";
}

function collectResponsesImageBase64(item: Record<string, unknown>) {
    const values: string[] = [];
    const result = getResponsesImageResultBase64(item.result);
    if (result) values.push(result);
    values.push(...collectResponsesImageStrings(item));
    return Array.from(new Set(values));
}

function parseResponsesPayload(payload: ResponsesApiResponse, mime: string): GeneratedImage[] {
    if (typeof payload.code === "number" && payload.code !== 0) {
        throw new ImageRequestError(payload.msg || "请求失败", payload);
    }
    const images =
        payload.output
            ?.filter((item) => item.type === "image_generation_call")
            .flatMap((item) => collectResponsesImageBase64(item).filter(Boolean).map((value) => {
                const dataUrl = normalizeBase64Image(value, imageMime(item.output_format) || imageMime(item.mime_type) || mime);
                return { id: nanoid(), dataUrl, mimeType: imageMime(dataUrl) };
            })) || [];

    if (images.length === 0) {
        throw new ImageRequestError("Responses API 没有返回图片", payload);
    }

    return images;
}

function readAxiosError(error: unknown, fallback: string) {
    if (axios.isAxiosError<{ error?: { message?: string }; msg?: string; code?: number }>(error)) {
        const responseData = error.response?.data;
        return responseData?.msg || responseData?.error?.message || (error.response?.status ? `${fallback}：${error.response.status}` : fallback);
    }
    return error instanceof Error ? error.message : fallback;
}

async function fetchErrorDetail(response: Response, fallback: string) {
    try {
        const text = await response.text();
        if (!text.trim()) return { message: `${fallback}：${response.status}`, detail: `${response.status} ${response.statusText}` };
        try {
            const payload = JSON.parse(text) as { error?: { message?: string }; msg?: string; message?: string };
            return { message: payload.msg || payload.error?.message || payload.message || `${fallback}：${response.status}`, detail: payload };
        } catch {
            return { message: text.trim() || `${fallback}：${response.status}`, detail: text };
        }
    } catch {
        return { message: `${fallback}：${response.status}`, detail: `${response.status} ${response.statusText}` };
    }
}

function formatErrorDetail(detail: unknown) {
    if (detail == null) return "";
    if (typeof detail === "string") return detail;
    try {
        return JSON.stringify(detail, null, 2);
    } catch {
        return String(detail);
    }
}

function timeoutError(timeoutSeconds: number) {
    return `请求超时：超过 ${timeoutSeconds} 秒仍未完成，请稍后重试。`;
}

async function withTimeout<T>(timeoutSeconds: number, externalSignal: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>) {
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), timeoutSeconds * 1000);
    try {
        return await run(externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal);
    } catch (error) {
        externalSignal?.throwIfAborted();
        if (controller.signal.aborted) throw new Error(timeoutError(timeoutSeconds));
        throw error;
    } finally {
        window.clearTimeout(timeoutId);
    }
}

function isTransientStatus(status: number) {
    return status === 429 || status === 502 || status === 503 || status === 504;
}

function retryDelay(attempt: number) {
    return 700 * attempt;
}

async function requestWithTransientRetry(run: () => Promise<Response>, retries = 2) {
    let lastError: unknown;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
        try {
            const response = await run();
            if (!isTransientStatus(response.status) || attempt === retries) return response;
            lastError = new Error(`上游接口临时不可用：${response.status}`);
        } catch (error) {
            if (error instanceof DOMException && error.name === "AbortError") throw error;
            lastError = error;
            if (attempt === retries) throw error;
        }
        await new Promise((resolve) => window.setTimeout(resolve, retryDelay(attempt + 1)));
    }
    throw lastError instanceof Error ? lastError : new Error("请求失败");
}

function parseServerSentEventBlock(block: string) {
    const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n")
        .trim();
    if (!data || data === "[DONE]") return null;
    return JSON.parse(data) as Record<string, unknown>;
}

export async function readJsonServerSentEvents(response: Response, onEvent: (event: Record<string, unknown>) => void) {
    if (!response.body) throw new ImageRequestError("接口未返回可读取的流式响应", `${response.status} ${response.statusText}`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const events: Record<string, unknown>[] = [];

    const processBlock = (block: string) => {
        let event: Record<string, unknown> | null = null;
        try {
            event = parseServerSentEventBlock(block);
        } catch (error) {
            throw new ImageRequestError(error instanceof Error ? error.message : "流式响应解析失败", block);
        }
        if (!event) return;
        events.push(event);
        const error = event.error;
        if (error && typeof error === "object" && !Array.isArray(error) && typeof (error as { message?: unknown }).message === "string") {
            throw new ImageRequestError((error as { message: string }).message, event);
        }
        onEvent(event);
    };

    while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let separatorIndex = buffer.search(/\r?\n\r?\n/);
        while (separatorIndex >= 0) {
            const separator = buffer.match(/\r?\n\r?\n/)?.[0] || "\n\n";
            processBlock(buffer.slice(0, separatorIndex));
            buffer = buffer.slice(separatorIndex + separator.length);
            separatorIndex = buffer.search(/\r?\n\r?\n/);
        }
    }
    buffer += decoder.decode();
    if (buffer.trim()) processBlock(buffer);
    return events;
}

export function isEventStreamResponse(response: Response) {
    return response.headers.get("Content-Type")?.toLowerCase().includes("text/event-stream") ?? false;
}

async function parseImagesStreamResponse(response: Response, mime: string): Promise<GeneratedImage[]> {
    const imageItems = new Map<string, Record<string, unknown>>();
    let resultPayload: ImageApiResponse | null = null;
    const events = await readJsonServerSentEvents(response, (event) => {
        const object = typeof event.object === "string" ? event.object : "";
        if (object === "image.generation.result" || object === "image.edit.result") {
            resultPayload = event as ImageApiResponse;
        }
        if ((typeof event.b64_json === "string" && event.b64_json) || (typeof event.url === "string" && event.url)) {
            const imageIndex =
                typeof event.image_index === "number" || typeof event.image_index === "string" ? String(event.image_index) : `event-${imageItems.size}`;
            imageItems.set(imageIndex, event);
        }
    });
    if (resultPayload) return parseImagePayload(resultPayload, mime);
    if (imageItems.size) return parseImagePayload({ data: Array.from(imageItems.values()) }, mime);
    throw new ImageRequestError("流式接口未返回最终图片数据", events);
}

async function parseResponsesStreamResponse(response: Response, mime: string): Promise<GeneratedImage[]> {
    let completedPayload: ResponsesApiResponse | null = null;
    const output: Record<string, unknown>[] = [];
    const partialImages: string[] = [];
    const events = await readJsonServerSentEvents(response, (event) => {
        if (event.type === "response.image_generation_call.partial_image") {
            const b64 = getStringRecordValue(event, "partial_image_b64");
            if (b64) partialImages.push(b64);
            return;
        }
        const responsePayload = event.response;
        if (responsePayload && typeof responsePayload === "object" && !Array.isArray(responsePayload)) {
            completedPayload = responsePayload as ResponsesApiResponse;
        }
        const item = event.item;
        if (item && typeof item === "object" && !Array.isArray(item) && (item as Record<string, unknown>).type === "image_generation_call") {
            output.push(item as Record<string, unknown>);
        }
    });
    try {
        return parseResponsesPayload(completedPayload || { output }, mime);
    } catch (error) {
        if (!partialImages.length) {
            throw new ImageRequestError(error instanceof Error ? error.message : "Responses API 没有返回图片", {
                completedPayload,
                output,
                events,
            });
        }
        const lastPartialImage = partialImages[partialImages.length - 1];
        return [{ id: nanoid(), dataUrl: normalizeBase64Image(lastPartialImage, mime) }];
    }
}

function withSystemPrompt(config: AiConfig, prompt: string) {
    const systemPrompt = (config.systemPrompts.image || config.systemPrompt).trim();
    return systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt;
}

function withPromptGuard(config: AiConfig, prompt: string) {
    return config.codexCli ? `${PROMPT_REWRITE_GUARD_PREFIX}\n${prompt}` : prompt;
}

function usesAccountProxy(config: AiConfig) {
    const token = useUserStore.getState().token;
    return config.channelMode === "remote" || (config.channelMode === "local" && Boolean(token));
}

export function aiApiUrl(config: AiConfig, path: string) {
    if (usesAccountProxy(config)) return `/api/v1${path}`;
    const channel = localChannelForActiveModel(config);
    return buildApiUrl(channel?.baseUrl || config.baseUrl, path);
}

export function aiHeaders(config: AiConfig, contentType?: string) {
    const token = useUserStore.getState().token;
    if (config.channelMode === "remote" && !token) throw new Error("请先登录后再使用云端渠道");
    if (config.channelMode === "remote") {
        return {
            Authorization: `Bearer ${token}`,
            ...(channelIdForActiveModel(config) ? { "X-Model-Channel-ID": channelIdForActiveModel(config) } : {}),
            ...(contentType ? { "Content-Type": contentType } : {}),
        };
    }
    if (token) {
        const userChannelId = channelIdForActiveModel(config);
        return {
            Authorization: `Bearer ${token}`,
            ...(userChannelId ? { "X-User-Model-Channel-ID": userChannelId } : {}),
            ...(contentType ? { "Content-Type": contentType } : {}),
        };
    }
    if (isGeminiConfig(config)) return geminiDirectHeaders(config);
    return {
        Authorization: `Bearer ${localChannelForActiveModel(config)?.apiKey || config.apiKey}`,
        ...modelChannelAttributionHeaders(channelProtocolForConfig(config)),
        ...(contentType ? { "Content-Type": contentType } : {}),
    };
}

export function refreshRemoteUser(config: AiConfig) {
    if (usesAccountProxy(config)) void useUserStore.getState().hydrateUser();
}

async function writeLocalAICallLog(config: AiConfig, endpoint: string, startedAt: number, status: number, timeoutSeconds: number, requestBody: string, responseBody: string, error: string) {
    if (config.channelMode !== "local" || usesAccountProxy(config)) return;
    const token = useUserStore.getState().token;
    if (!token) return;
    const channel = localChannelForActiveModel(config);
    await fetch("/api/v1/ai-logs", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
            endpoint,
            method: "POST",
            model: config.model,
            channelId: channel?.id || config.activeChannelId || "",
            channelName: channel?.name || "本地直连",
            status,
            durationMs: Date.now() - startedAt,
            credits: 0,
            requestBody,
            responseBody,
            error,
        }),
    }).catch(() => { });
}

function stringifyLogPayload(value: unknown) {
    if (typeof value === "string") return value;
    try {
        const cloned = JSON.parse(JSON.stringify(value)) as unknown;
        redactLogImages(cloned);
        return JSON.stringify(cloned, null, 2);
    } catch {
        return String(value || "");
    }
}

function redactLogImages(value: unknown) {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
        value.forEach(redactLogImages);
        return;
    }
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
        const item = record[key];
        if (typeof item === "string" && (item.startsWith("data:image/") || item.length > 2048 && looksLikeBase64(item))) {
            record[key] = `[redacted image/string len=${item.length}]`;
            continue;
        }
        redactLogImages(item);
    }
}

function looksLikeBase64(value: string) {
    return /^[A-Za-z0-9+/=]+$/.test(value.slice(0, 200));
}

function summarizeFormData(formData: FormData) {
    const fields: Record<string, string[]> = {};
    const files: Array<{ field: string; name: string; size: number; type: string }> = [];
    formData.forEach((value, key) => {
        if (value instanceof File) {
            files.push({ field: key, name: value.name, size: value.size, type: value.type });
            return;
        }
        fields[key] = [...(fields[key] || []), String(value)];
    });
    return { fields, files };
}

function summarizeGeneratedImages(images: GeneratedImage[], source: string) {
    return stringifyLogPayload({
        source,
        imageCount: images.length,
        images: images.map((image) => ({ id: image.id, dataUrl: image.dataUrl.startsWith("data:image/") ? `[redacted image len=${image.dataUrl.length}]` : image.dataUrl })),
    });
}

function withSystemMessage(config: AiConfig, messages: ChatCompletionMessage[]) {
    const systemPrompt = (config.systemPrompts.text || config.systemPrompt).trim();
    return systemPrompt ? [{ role: "system" as const, content: systemPrompt }, ...messages] : messages;
}

function isMiniMaxMetasoBaseUrl(baseUrl = "") {
    return baseUrl.trim().replace(/\/+$/, "") === modelChannelDefaultBaseUrls.minimax;
}

function miniMaxImageProvider(config: AiConfig) {
    if (!miniMaxImageModels.includes(config.model)) return;
    const channelId = channelIdForActiveModel(config);
    const channel = config.channelMode === "remote"
        ? config.publicChannels.find((item) => item.id === channelId)
        : localChannelForActiveModel(config);
    if (channel?.protocol !== "minimax") return;
    if (isMiniMaxOfficialBaseUrl(channel.baseUrl)) return "official";
    if (config.model === miniMaxImageModels[0] && isMiniMaxMetasoBaseUrl(channel.baseUrl) && (!usesAccountProxy(config) || channel.id === channelId)) return "metaso";
}

async function createMiniMaxImageBody(config: AiConfig, prompt: string, references: ReferenceImage[], params: ImageRequestParams, metaso: boolean) {
    const body: Record<string, unknown> = {
        model: config.model,
        prompt: withPromptGuard(config, withSystemPrompt(config, prompt)),
        ...(!metaso ? { n: params.n } : {}),
    };
    const size = config.size.trim().toLowerCase();
    if (/^\d+x\d+$/.test(size)) {
        body.size = size;
    } else if (metaso) {
        const ratio = size && size !== "auto" ? size : "";
        const area = MINIMAX_IMAGE_AREAS[params.quality];
        if (ratio || area) body.size = resolveSize(params.quality, ratio || "16:9", area ? Number.parseInt(area, 10) * 1024 : 1920);
    } else {
        if (size && size !== "auto") body.aspect_ratio = size;
        const area = MINIMAX_IMAGE_AREAS[params.quality];
        if (area) body.area = area;
    }
    if (references.length) {
        body.images = await Promise.all(references.map(async (reference) => ({ image_url: await imageToDataUrl(reference) })));
    }
    if (config.imageOutputFormat) body.output_format = config.imageOutputFormat;
    if (!metaso) {
        if (config.responseFormatB64Json) body.response_format = "b64_json";
        else if (config.streamImages) body.stream = true;
    }
    return body;
}

async function requestImageGenerationSingle(
    config: AiConfig & { seedIndex?: number; seedCount?: number },
    prompt: string,
    params: ImageRequestParams,
    preparedRequest?: { endpoint: "/images/generations" | "/images/edits"; body: Record<string, unknown>; metaso: boolean },
): Promise<GeneratedImage[]> {
    const mime = IMAGE_MIME;

    if (!preparedRequest && isGeminiConfig(config)) return requestGeminiImageSingle(config, prompt, [], params);

    // 针对 Agnes 渠道文生图模型定制精简 Payload，避免传入官方文档未声明的 seed 参数。
    if (!preparedRequest && isAgnesImageModel(config.model)) {
        const body: Record<string, unknown> = {
            model: config.model,
            prompt: withPromptGuard(config, withSystemPrompt(config, prompt)),
        };
        applyAgnesImageSize(body, config, params);

        return requestAndParseImages(
            config,
            "/images/generations",
            body,
            params.timeoutSeconds,
            () =>
                requestWithTransientRetry(() =>
                    withTimeout(params.timeoutSeconds, params.signal, (signal) =>
                        fetch(aiApiUrl(config, "/images/generations"), {
                            method: "POST",
                            headers: aiHeaders(config, "application/json"),
                            body: JSON.stringify(body),
                            signal,
                        }),
                    ),
                ),
            async (response) => {
                if (config.streamImages && isEventStreamResponse(response)) {
                    const images = await parseImagesStreamResponse(response, mime);
                    return { images, responseBody: summarizeGeneratedImages(images, "event-stream") };
                }
                const payload = (await response.json()) as ImageApiResponse;
                const images = parseImagePayload(payload, mime);
                return { images, responseBody: stringifyLogPayload(payload) };
            },
        );
    }

    const endpoint = preparedRequest?.endpoint ?? "/images/generations";
    const body = preparedRequest?.body ?? {
        model: config.model,
        prompt: withPromptGuard(config, withSystemPrompt(config, prompt)),
    };
    if (!preparedRequest) {
        applyImageGenerationParams(body, config, params);
        applyImageGenerationOptions(body, config, params);
    }

    const directProvider = !usesAccountProxy(config)
        ? (preparedRequest ? (channelProtocolForConfig(config) === "ucloud" ? "ucloud" : preparedRequest.metaso ? "metaso" : null) : directAIProviderForConfig(config))
        : null;
    if (directProvider) {
        const { requestDirectImages } = await import("@/services/api/direct-ai");
        return parseImagePayload(await requestDirectImages(config, directProvider, endpoint, body, params.timeoutSeconds, params.signal), mime);
    }

    return requestAndParseImages(
        config,
        endpoint,
        body,
        params.timeoutSeconds,
        () =>
            requestWithTransientRetry(
                () =>
                    withTimeout(params.timeoutSeconds, params.signal, (signal) =>
                        fetch(aiApiUrl(config, endpoint), {
                            method: "POST",
                            headers: aiHeaders(config, "application/json"),
                            body: JSON.stringify(body),
                            signal,
                        }),
                    ),
                preparedRequest ? 0 : undefined,
            ),
        async (response) => {
            if (config.streamImages && isEventStreamResponse(response)) {
                const images = await parseImagesStreamResponse(response, mime);
                return { images, responseBody: summarizeGeneratedImages(images, "event-stream") };
            }
            const payload = (await response.json()) as ImageApiResponse;
            return { images: parseImagePayload(payload, mime), responseBody: stringifyLogPayload(payload) };
        },
    );
}

async function createGrokImageEditBody(config: AiConfig, prompt: string, references: ReferenceImage[], params: ImageRequestParams) {
    const body: Record<string, unknown> = {
        model: config.model,
        prompt: withPromptGuard(config, withSystemPrompt(config, prompt)),
        images: await Promise.all(references.map(async (image) => ({ url: await imageToDataUrl(image) }))),
    };
    if (params.n > 1) body.n = params.n;
    applyImageGenerationParams(body, config, params, "edit");
    if (config.responseFormatB64Json) body.response_format = "b64_json";
    if (config.streamImages) {
        body.stream = true;
        body.partial_images = params.streamPartialImages;
    }
    return body;
}

async function requestGrokImageEditSingle(config: AiConfig, prompt: string, references: ReferenceImage[], params: ImageRequestParams): Promise<GeneratedImage[]> {
    const mime = IMAGE_MIME;
    const body = await createGrokImageEditBody(config, prompt, references, params);
    return requestAndParseImages(
        config,
        "/images/edits",
        body,
        params.timeoutSeconds,
        () =>
            requestWithTransientRetry(() =>
                withTimeout(params.timeoutSeconds, params.signal, (signal) =>
                    fetch(aiApiUrl(config, "/images/edits"), {
                        method: "POST",
                        headers: aiHeaders(config, "application/json"),
                        body: JSON.stringify(body),
                        signal,
                    }),
                ),
            ),
        async (response) => {
            if (config.streamImages && isEventStreamResponse(response)) {
                const images = await parseImagesStreamResponse(response, mime);
                return { images, responseBody: summarizeGeneratedImages(images, "event-stream") };
            }
            const payload = (await response.json()) as ImageApiResponse;
            return { images: parseImagePayload(payload, mime), responseBody: stringifyLogPayload(payload) };
        },
    );
}

async function requestImageEditSingle(config: AiConfig, prompt: string, references: ReferenceImage[], params: ImageRequestParams): Promise<GeneratedImage[]> {
    if (isGeminiConfig(config)) return requestGeminiImageSingle(config, prompt, references, params);
    if (isGrok2APIImageConfig(config)) return requestGrokImageEditSingle(config, prompt, references, params);

    const mime = IMAGE_MIME;
    const formData = new FormData();
    formData.set("model", config.model);
    formData.set("prompt", withPromptGuard(config, withSystemPrompt(config, prompt)));
    if (params.n > 1) formData.set("n", String(params.n));
    if (params.size) formData.set("size", params.size);
    if (config.imageOutputFormat) formData.set("output_format", config.imageOutputFormat);
    if (params.quality && !config.codexCli) formData.set("quality", params.quality);
    if (config.responseFormatB64Json) formData.set("response_format", "b64_json");
    if (config.streamImages) {
        formData.set("stream", "true");
        formData.set("partial_images", String(params.streamPartialImages));
    }
    await appendImageEditReferences(formData, config, references);

    const directProvider = !usesAccountProxy(config) ? directAIProviderForConfig(config) : null;
    if (directProvider) {
        const { requestDirectImages } = await import("@/services/api/direct-ai");
        return parseImagePayload(await requestDirectImages(config, directProvider, "/images/edits", formData, params.timeoutSeconds, params.signal), mime);
    }

    return requestAndParseImages(
        config,
        "/images/edits",
        summarizeFormData(formData),
        params.timeoutSeconds,
        () =>
            requestWithTransientRetry(() =>
                withTimeout(params.timeoutSeconds, params.signal, (signal) =>
                    fetch(aiApiUrl(config, "/images/edits"), {
                        method: "POST",
                        headers: aiHeaders(config),
                        body: formData,
                        signal,
                    }),
                ),
            ),
        async (response) => {
            if (config.streamImages && isEventStreamResponse(response)) {
                const images = await parseImagesStreamResponse(response, mime);
                return { images, responseBody: summarizeGeneratedImages(images, "event-stream") };
            }
            const payload = (await response.json()) as ImageApiResponse;
            return { images: parseImagePayload(payload, mime), responseBody: stringifyLogPayload(payload) };
        },
    );
}

function createResponsesImageTool(config: AiConfig, params: ImageRequestParams, isEdit: boolean) {
    const tool: Record<string, unknown> = {
        type: "image_generation",
        action: isEdit ? "edit" : "generate",
        size: params.size || "auto",
    };
    if (config.imageOutputFormat) tool.output_format = config.imageOutputFormat;
    if (params.quality && !config.codexCli) tool.quality = params.quality;
    if (config.streamImages) tool.partial_images = params.streamPartialImages;
    return tool;
}

function createResponsesInput(config: AiConfig, prompt: string, inputImageDataUrls: string[]) {
    const text = config.codexCli ? `${PROMPT_REWRITE_GUARD_PREFIX}\n${prompt}` : prompt;
    if (!inputImageDataUrls.length) return text;
    return [
        {
            role: "user",
            content: [
                { type: "input_text", text },
                ...inputImageDataUrls.map((dataUrl) => ({
                    type: "input_image",
                    image_url: dataUrl,
                })),
            ],
        },
    ];
}

function createChatImageBody(config: AiConfig, prompt: string, inputImageDataUrls: string[], params: ImageRequestParams) {
    const image = geminiImageSettings(config.model, config.quality, config.size, params.size);
    const imageConfig = {
        ...(image.aspectRatio ? { aspect_ratio: image.aspectRatio } : {}),
        ...(image.imageSize ? { image_size: image.imageSize } : {}),
        ...(config.imageOutputFormat ? { output_format: config.imageOutputFormat } : {}),
    };
    const text = withPromptGuard(config, withSystemPrompt(config, prompt));
    return {
        model: config.model,
        messages: [{
            role: "user",
            content: inputImageDataUrls.length
                ? [{ type: "text", text }, ...inputImageDataUrls.map((url) => ({ type: "image_url", image_url: { url } }))]
                : text,
        }],
        modalities: ["image", "text"],
        ...(Object.keys(imageConfig).length ? { image_config: imageConfig } : {}),
        stream: false,
    };
}

async function requestResponsesSingle(config: AiConfig, prompt: string, inputImageDataUrls: string[], params: ImageRequestParams): Promise<GeneratedImage[]> {
    const mime = IMAGE_MIME;
    const body: Record<string, unknown> = {
        model: config.model,
        input: createResponsesInput(config, withSystemPrompt(config, prompt), inputImageDataUrls),
        tools: [createResponsesImageTool(config, params, inputImageDataUrls.length > 0)],
        tool_choice: "required",
    };
    if (config.streamImages) body.stream = true;

    return requestAndParseImages(
        config,
        "/responses",
        body,
        params.timeoutSeconds,
        () =>
            requestWithTransientRetry(() =>
                withTimeout(params.timeoutSeconds, params.signal, (signal) =>
                    fetch(aiApiUrl(config, "/responses"), {
                        method: "POST",
                        headers: aiHeaders(config, "application/json"),
                        body: JSON.stringify(body),
                        signal,
                    }),
                ),
            ),
        async (response) => {
            if (config.streamImages && isEventStreamResponse(response)) {
                const images = await parseResponsesStreamResponse(response, mime);
                return { images, responseBody: summarizeGeneratedImages(images, "event-stream") };
            }
            const payload = (await response.json()) as ResponsesApiResponse;
            return { images: parseResponsesPayload(payload, mime), responseBody: stringifyLogPayload(payload) };
        },
    );
}

async function requestChatImagesSingle(config: AiConfig, prompt: string, inputImageDataUrls: string[], params: ImageRequestParams): Promise<GeneratedImage[]> {
    const body = createChatImageBody(config, prompt, inputImageDataUrls, params);
    return requestAndParseImages(
        config,
        "/chat/completions",
        body,
        params.timeoutSeconds,
        () => requestWithTransientRetry(() => withTimeout(params.timeoutSeconds, params.signal, (signal) => fetch(aiApiUrl(config, "/chat/completions"), {
            method: "POST",
            headers: aiHeaders(config, "application/json"),
            body: JSON.stringify(body),
            signal,
        }))),
        async (response) => {
            const payload = await response.json() as ChatImagesApiResponse;
            return { images: parseChatImagesPayload(payload), responseBody: stringifyLogPayload(payload) };
        },
    );
}

async function requestAndParseImages(config: AiConfig, endpoint: string, requestBody: unknown, timeoutSeconds: number, fetchResponse: () => Promise<Response>, parseResponse: (response: Response) => Promise<ParsedImageResponse>) {
    const startedAt = Date.now();
    let logged = false;
    try {
        const response = await fetchResponse();
        if (!response.ok) {
            const error = await fetchErrorDetail(response, "请求失败");
            logged = true;
            void writeLocalAICallLog(config, endpoint, startedAt, response.status, timeoutSeconds, stringifyLogPayload(requestBody), stringifyLogPayload(error.detail || error.message), error.message);
            throw new ImageRequestError(error.message, error.detail);
        }
        const parsed = await parseResponse(response);
        logged = true;
        void writeLocalAICallLog(config, endpoint, startedAt, response.status, timeoutSeconds, stringifyLogPayload(requestBody), parsed.responseBody, "");
        return parsed.images;
    } catch (error) {
        if (!logged) {
            void writeLocalAICallLog(config, endpoint, startedAt, 0, timeoutSeconds, stringifyLogPayload(requestBody), "", error instanceof ImageRequestError ? error.detail || error.message : error instanceof Error ? error.message : "请求失败");
        }
        throw error;
    }
}

async function requestImages(config: AiConfig & { seedIndex?: number; seedCount?: number }, prompt: string, references: ReferenceImage[], signal?: AbortSignal): Promise<GeneratedImage[]> {
	const translation = await findParameterTranslation(config);
	if (translation) {
		const input = await imageTranslationInput(config,prompt,references,createImageRequestParams(config));
		const result = await executeParameterTranslation(config,translation,input,signal);
		return result.urls.map((dataUrl) => ({id:nanoid(),dataUrl}));
	}
    assertImageReferencesSupported(config.model, references);
    if (config.imageOutputFormat === "gif" || config.imageOutputFormat === "svg") config = { ...config, streamImages: "" };
    const params = { ...createImageRequestParams(config), signal };
    const ucloud = channelProtocolForConfig(config) === "ucloud";
    if (ucloud && params.n === 1) {
        const { createUCloudImageBody } = await import("./ucloud");
        const endpoint = references.length ? "/images/edits" : "/images/generations";
        const body = await createUCloudImageBody(config, withPromptGuard(config, withSystemPrompt(config, prompt)), references, MINIMAX_IMAGE_AREAS[params.quality] || "1K");
        return requestImageGenerationSingle(config, prompt, params, { endpoint, body, metaso: false });
    }
    const miniMax = miniMaxImageProvider(config);
    const metaso = miniMax === "metaso";
    if (miniMax && params.n <= (metaso ? 1 : 10)) {
        const endpoint = references.length ? "/images/edits" : "/images/generations";
        const body = await createMiniMaxImageBody(config, prompt, references, params, metaso);
        return requestImageGenerationSingle(config, prompt, params, { endpoint, body, metaso });
    }
    const apimartEdit = config.apiMode !== "chat" && config.apiMode !== "responses" && channelProtocolForConfig(config) === "apimart";
    const inputImageDataUrls = !ucloud && !miniMax && references.length && !apimartEdit ? await Promise.all(references.map((image) => imageToDataUrl(image))) : [];
    const useConcurrentSingleRequests = ucloud || miniMax || isGeminiConfig(config) || config.apiMode === "responses" || config.apiMode === "chat" || config.codexCli || config.streamImages || isZhipuImageModel(config.model);
    if (params.n > 1 && useConcurrentSingleRequests) {
        const results = await Promise.allSettled(Array.from({ length: params.n }, () => requestImages({ ...config, count: "1" }, prompt, references, signal)));
        const images = results.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
        if (images.length) return images;
        const firstError = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
        throw firstError?.reason || new Error("所有并发请求均失败");
    }
    if (references.length && isAgnesImageModel(config.model)) {
        return requestAgnesImageEdit(config, prompt, references, params);
    }
    if (config.apiMode === "chat" && !isGeminiConfig(config) && !isZhipuImageModel(config.model)) return requestChatImagesSingle(config, prompt, inputImageDataUrls, params);
    if (config.apiMode === "responses" && !isGeminiConfig(config) && !isZhipuImageModel(config.model)) return requestResponsesSingle(config, prompt, inputImageDataUrls, params);
    return references.length ? requestImageEditSingle(config, prompt, references, params) : requestImageGenerationSingle(config, prompt, params);
}

async function imageTranslationInput(config: AiConfig, prompt: string, references: ReferenceImage[], params: ImageRequestParams): Promise<TranslationInput> {
    return {
        kind: "image",
        variables: {
            model: config.model,
            prompt: withPromptGuard(config, withSystemPrompt(config, prompt)),
            size: params.size,
            aspectRatio: normalizeTranslationAspectRatio(config.size),
            quality: config.quality,
            imageOutputFormat: config.imageOutputFormat || "",
            count: params.n,
            images: await Promise.all(references.map(async (ref) => publicHttpUrl(ref.url) || publicHttpUrl(ref.dataUrl) || imageToDataUrl(ref))),
        },
    };
}

async function syncCanvasImageTask(task: CanvasImageTask, resultId = task.started_at): Promise<CanvasImageTask> {
    if (!["completed", "complete", "done", "succeeded", "success"].includes((task.status || "").toLowerCase())) return task;
    const urls = [...new Set([...(task.image_urls || []), task.image_url || task.url || ""].map((url) => url.trim()).filter(Boolean))];
    const imageStorage = await Promise.all(urls.map((url, index) => autoSyncImage(url, `${task.id}:${resultId}:${index}`, index === 0 ? task.storageKey : undefined, index === 0 ? task.mimeType : undefined)));
    if (!imageStorage.some(Boolean)) return task;
    const syncedUrls = urls.map((url, index) => imageStorage[index]?.url || url);
    const stored = imageStorage[0];
    return { ...task, ...(stored ? { storageKey: stored.storageKey, bytes: stored.bytes, mimeType: stored.mimeType } : {}), url: syncedUrls[0], image_url: syncedUrls[0], ...(task.image_urls?.length ? { image_urls: syncedUrls } : {}), imageStorage };
}

export async function requestGeneration(config: AiConfig & { seedIndex?: number; seedCount?: number }, prompt: string) {
    return requestEdit(config, prompt, []);
}

export async function requestEdit(config: AiConfig & { seedIndex?: number; seedCount?: number }, prompt: string, references: ReferenceImage[]) {
    try {
        const token = useUserStore.getState().token;
        const images = await requestImages(config, prompt, references);
        if (token !== useUserStore.getState().token) return images;
        refreshRemoteUser(config);
        return Promise.all(images.map(async (image) => {
            const stored = await autoSyncImage(image.dataUrl, image.id, image.storageKey, image.mimeType);
            return stored ? { id: image.id, dataUrl: stored.url, seed: image.seed, storageKey: stored.storageKey, width: stored.width, height: stored.height, bytes: stored.bytes, mimeType: stored.mimeType } : image;
        }));
    } catch (error) {
        if (error instanceof ImageRequestError) throw error;
        throw new Error(error instanceof Error ? error.message : "请求失败");
    }
}

export async function createCanvasImageTask(config: AiConfig & { seedIndex?: number; seedCount?: number }, prompt: string, references: ReferenceImage[], options: CanvasImageTaskOptions = {}): Promise<CanvasImageTask> {
    const token = useUserStore.getState().token;
	const translation = await findParameterTranslation(config);
    if (token !== useUserStore.getState().token) throw new DOMException("登录状态已变化", "AbortError");
    if (!usesAccountProxy(config)) {
        const images = await requestImages({ ...config, count: "1" }, prompt, references, options.signal);
        options.signal?.throwIfAborted();
        if (token !== useUserStore.getState().token) throw new DOMException("登录状态已变化", "AbortError");
        const [image] = images;
        if (!image) throw new Error("接口没有返回图片");
        return syncCanvasImageTask({
            id: options.clientTaskId || nanoid(),
            source: options.source || "canvas",
            source_id: options.sourceId || "",
            node_id: options.nodeId || "",
            model: config.model,
            prompt,
            status: "completed",
            progress: 100,
            image_url: image.dataUrl,
            mimeType: image.mimeType || imageMime(image.dataUrl),
            ...(translation ? { image_urls: images.map((item) => item.dataUrl) } : {}),
        }, image.id);
    }
    if (!translation && (config.imageOutputFormat === "gif" || config.imageOutputFormat === "svg")) config = { ...config, streamImages: "" };
    const params = createImageRequestParams({ ...config, count: "1" });
    const request: RequestInit = translation ? {method:"POST",headers:translationHeaders(config,translation),body:JSON.stringify({endpoint:references.length ? "/images/edits" : "/images/generations",nodeId:options.nodeId || "",source:options.source || "canvas",sourceId:options.sourceId || "",clientTaskId:options.clientTaskId || "",prompt,request:translationBody(config,await imageTranslationInput(config,prompt,references,params))})} : await createCanvasImageTaskRequest({ ...config, count: "1" }, prompt, references, params, options);
    options.signal?.throwIfAborted();
    if (token !== useUserStore.getState().token) throw new DOMException("登录状态已变化", "AbortError");
    options.onServerTask?.();
    const response = await fetch("/api/v1/canvas/image-tasks", request);
    if (!response.ok) {
        const error = await fetchErrorDetail(response, "图片任务创建失败");
        throw new ImageRequestError(error.message, error.detail);
    }
    const payload = (await response.json()) as { code?: number; msg?: string; data?: CanvasImageTask };
    if (payload.code !== 0 || !payload.data) throw new ImageRequestError(payload.msg || "图片任务创建失败", payload);
    if (token !== useUserStore.getState().token) return payload.data;
    refreshRemoteUser(config);
    return syncCanvasImageTask(payload.data);
}

export async function pollCanvasImageTaskStatus(taskId: string, signal?: AbortSignal): Promise<CanvasImageTask> {
    const token = useUserStore.getState().token;
    if (!token) throw new Error("请先登录后再使用云端渠道");
    const response = await fetch(`/api/v1/canvas/image-tasks/${encodeURIComponent(taskId)}`, {
        signal,
        headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) {
        const error = await fetchErrorDetail(response, "读取图片任务失败");
        throw new ImageRequestError(error.message, error.detail);
    }
    const payload = (await response.json()) as { code?: number; msg?: string; data?: CanvasImageTask };
    if (payload.code !== 0 || !payload.data) throw new ImageRequestError(payload.msg || "读取图片任务失败", payload);
    if (token !== useUserStore.getState().token) throw new DOMException("登录状态已变化", "AbortError");
    return syncCanvasImageTask(payload.data);
}

async function createCanvasImageTaskRequest(config: AiConfig & { seedIndex?: number; seedCount?: number }, prompt: string, references: ReferenceImage[], params: ImageRequestParams, options: CanvasImageTaskOptions): Promise<RequestInit> {
    assertImageReferencesSupported(config.model, references);
    const taskChannelId = channelIdForActiveModel(config);
    const taskChannelHeader: Record<string, string> = config.channelMode === "remote" && taskChannelId ? { "X-Model-Channel-ID": taskChannelId } : {};
    const tokenHeaders = { ...aiHeaders(config), ...taskChannelHeader };
    const jsonHeaders = { ...aiHeaders(config, "application/json"), ...taskChannelHeader };
    const meta = { nodeId: options.nodeId || "", source: options.source || "canvas", sourceId: options.sourceId || "", clientTaskId: options.clientTaskId || "", prompt, channelId: taskChannelId };
    if (channelProtocolForConfig(config) === "ucloud") {
        const { createUCloudImageBody } = await import("./ucloud");
        const body = await createUCloudImageBody(config, withPromptGuard(config, withSystemPrompt(config, prompt)), references, MINIMAX_IMAGE_AREAS[params.quality] || "1K");
        return { method: "POST", headers: jsonHeaders, body: JSON.stringify({ endpoint: references.length ? "/images/edits" : "/images/generations", ...meta, request: body }) };
    }
    const miniMax = miniMaxImageProvider(config);
    if (miniMax) {
        const endpoint = references.length ? "/images/edits" : "/images/generations";
        const body = await createMiniMaxImageBody(config, prompt, references, params, miniMax === "metaso");
        return { method: "POST", headers: jsonHeaders, body: JSON.stringify({ endpoint, ...meta, request: body }) };
    }
    if (isGeminiConfig(config)) {
        const body = await createGeminiImageBody(config, prompt, references, params);
        return {
            method: "POST",
            headers: jsonHeaders,
            body: JSON.stringify({ endpoint: references.length ? "/images/edits" : "/images/generations", ...meta, request: body }),
        };
    }
    if (references.length && isAgnesImageModel(config.model)) {
        const imageUrls = await Promise.all(
            references.map(async (ref) => {
                const resolvedUrl = await resolveImageUrl(ref.storageKey, "");
                for (const url of [ref.dataUrl, ref.url, resolvedUrl]) {
                    const publicUrl = publicHttpUrl(url);
                    if (publicUrl) return publicUrl;
                }
                return imageToDataUrl(ref);
            }),
        );
        const body: Record<string, unknown> = {
            model: config.model,
            prompt: withPromptGuard(config, withSystemPrompt(config, prompt)),
            extra_body: { image: imageUrls },
        };
        applyAgnesImageSize(body, config, params);
        return {
            method: "POST",
            headers: jsonHeaders,
            body: JSON.stringify({ endpoint: "/images/generations", ...meta, request: body }),
        };
    }
    if (config.apiMode === "chat" && !isZhipuImageModel(config.model)) {
        const inputImageDataUrls = references.length ? await Promise.all(references.map((image) => imageToDataUrl(image))) : [];
        return {
            method: "POST",
            headers: jsonHeaders,
            body: JSON.stringify({ endpoint: "/chat/completions", ...meta, request: createChatImageBody(config, prompt, inputImageDataUrls, params) }),
        };
    }
    if (config.apiMode === "responses" && !isZhipuImageModel(config.model)) {
        const inputImageDataUrls = references.length ? await Promise.all(references.map((image) => imageToDataUrl(image))) : [];
        const body: Record<string, unknown> = {
            model: config.model,
            input: createResponsesInput(config, withSystemPrompt(config, prompt), inputImageDataUrls),
            tools: [createResponsesImageTool(config, params, inputImageDataUrls.length > 0)],
            tool_choice: "required",
        };
        if (config.streamImages) body.stream = true;
        return {
            method: "POST",
            headers: jsonHeaders,
            body: JSON.stringify({ endpoint: "/responses", ...meta, request: body }),
        };
    }
    if (references.length && isGrok2APIImageConfig(config)) {
        const body = await createGrokImageEditBody(config, prompt, references, params);
        return {
            method: "POST",
            headers: jsonHeaders,
            body: JSON.stringify({ endpoint: "/images/edits", ...meta, request: body }),
        };
    }
    if (references.length) {
        const formData = new FormData();
        formData.set("_canvas_endpoint", "/images/edits");
        formData.set("_canvas_source", meta.source);
        formData.set("_canvas_node_id", meta.nodeId);
        formData.set("_canvas_source_id", meta.sourceId);
        formData.set("_canvas_task_id", meta.clientTaskId);
        formData.set("_canvas_prompt", meta.prompt);
        if (meta.channelId) formData.set("_canvas_channel_id", meta.channelId);
        formData.set("model", config.model);
        formData.set("prompt", withPromptGuard(config, withSystemPrompt(config, prompt)));
        if (params.n > 1) formData.set("n", String(params.n));
        if (params.quality && !config.codexCli) formData.set("quality", params.quality);
        if (config.responseFormatB64Json) formData.set("response_format", "b64_json");
        if (config.streamImages) {
            formData.set("stream", "true");
            formData.set("partial_images", String(params.streamPartialImages));
        }
        if (params.size) formData.set("size", params.size);
        if (config.imageOutputFormat) formData.set("output_format", config.imageOutputFormat);
        const image = await appendImageEditReferences(formData, config, references);
        if (image) {
            const request: Record<string, unknown> = Object.fromEntries([...formData].filter(([key]) => !key.startsWith("_canvas_")));
            applyImageGenerationOptions(request, config, params);
            return { method: "POST", headers: jsonHeaders, body: JSON.stringify({ endpoint: "/images/edits", ...meta, request: { ...request, image } }) };
        }
        return { method: "POST", headers: tokenHeaders, body: formData };
    }
    if (isAgnesImageModel(config.model)) {
        const body: Record<string, unknown> = {
            model: config.model,
            prompt: withPromptGuard(config, withSystemPrompt(config, prompt)),
        };
        applyAgnesImageSize(body, config, params);
        return {
            method: "POST",
            headers: jsonHeaders,
            body: JSON.stringify({ endpoint: "/images/generations", ...meta, request: body }),
        };
    }
    const body: Record<string, unknown> = {
        model: config.model,
        prompt: withPromptGuard(config, withSystemPrompt(config, prompt)),
    };
    applyImageGenerationParams(body, config, params);
    applyImageGenerationOptions(body, config, params);
    return {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ endpoint: "/images/generations", ...meta, request: body }),
    };
}

export async function requestImageQuestion(config: AiConfig, messages: ChatCompletionMessage[], onDelta: (text: string) => void, signal?: AbortSignal) {
    if (isGeminiConfig(config)) return requestGeminiText(config, messages, onDelta, signal);
    let answer = "";

    try {
        await withTimeout(IMAGE_REQUEST_TIMEOUT_SECONDS, signal, async (requestSignal) => {
            const response = await fetch(aiApiUrl(config, "/chat/completions"), {
                method: "POST",
                headers: { ...aiHeaders(config, "application/json"), ...(signal && usesAccountProxy(config) ? { "X-Canvas-Node-Request": "true" } : {}) },
                body: JSON.stringify({ model: config.model, messages: withSystemMessage(config, messages), stream: true }),
                signal: requestSignal,
            });
            if (!response.ok) {
                const error = await fetchErrorDetail(response, "请求失败");
                throw new ImageRequestError(
                    tokenDanceRecoveryMessage(channelProtocolForConfig(config) === "tokendance" ? response.headers.get("TokenDance-Recovery-Action") : null)
                        || error.message,
                    error.detail,
                );
            }
            if (isEventStreamResponse(response)) {
                await readJsonServerSentEvents(response, (event) => {
                    const delta = (event.choices as Array<{ delta?: { content?: string } }> | undefined)?.[0]?.delta?.content || "";
                    if (!delta) return;
                    answer += delta;
                    onDelta(answer);
                });
                return;
            }
            const payload = (await response.json()) as {
                code?: number;
                msg?: string;
                error?: { message?: string };
                choices?: Array<{ message?: { content?: string | null } }>;
                data?: { choices?: Array<{ message?: { content?: string | null } }> };
            };
            if (typeof payload.code === "number" && payload.code !== 0) throw new Error(payload.msg || "请求失败");
            const content = payload.choices?.[0]?.message?.content || payload.data?.choices?.[0]?.message?.content || "";
            if (!content && payload.error?.message) throw new Error(payload.error.message);
            if (content) {
                answer = content;
                onDelta(answer);
            }
        });
    } catch (error) {
        throw new Error(readAxiosError(error, "请求失败"));
    }
    refreshRemoteUser(config);
    return answer || "没有返回内容";
}

export async function fetchImageModels(config: AiConfig) {
    if (config.channelMode === "remote") return config.models;
    const channel = localChannelForActiveModel(config);
    if (channel?.protocol === "ucloud") return ["MiniMax-H3", "minimax-h3-lite", "Qwen-Image-2.1", "MiniMax-H3-Image", "indextts2.5", "indextts2"];
    if (channel?.protocol === "gemini") return fetchGeminiModels(channel.baseUrl, channel.apiKey);
    if (channel?.protocol === "autodl") return (await fetchAutoDLWorkflows(channel.baseUrl)).map((workflow) => workflow.uuid);
    if (isMiniMaxChannel(channel)) {
        if (isMiniMaxOfficialBaseUrl(channel?.baseUrl)) return [...miniMaxModels, ...miniMaxImageModels];
        if (isMiniMaxMetasoBaseUrl(channel?.baseUrl)) return [...miniMaxModels, miniMaxImageModels[0]];
        return [...miniMaxModels];
    }
    if (isMimoChannel(channel || { baseUrl: config.baseUrl })) return [...mimoModels];
    if (channel?.protocol === "ark" && buildApiUrl(channel.baseUrl, "").toLowerCase().endsWith("/api/plan/v3")) return [
        "doubao-seed-2.0-mini",
        "doubao-seed-2.0-lite",
        "deepseek-v4-flash",
        "glm-5.3-flash",
        "doubao-seed-2.1-turbo",
        "doubao-seed-evolving",
        "minimax-m3",
        "glm-5.3",
        "kimi-k2.7-code",
        "deepseek-v4-pro",
        "kimi-k3",
        "deepseek-v4.1-flash",
        "doubao-seedance-2.5",
        "doubao-seedance-2.0",
        "doubao-seedance-2.0-fast",
        "doubao-seedance-2.0-mini",
        "doubao-seedance-1.5-pro",
    ];
    try {
        const response = await axios.get<{ data?: Array<{ id?: string }>; error?: { message?: string } }>(buildApiUrl(config.baseUrl, "/models"), {
            headers: {
                Authorization: `Bearer ${config.apiKey}`,
                ...modelChannelAttributionHeaders(channel?.protocol || ""),
            },
            timeout: IMAGE_REQUEST_TIMEOUT_SECONDS * 1000,
        });
        return (response.data.data || [])
            .map((model) => model.id)
            .filter((id): id is string => Boolean(id))
            .sort((a, b) => a.localeCompare(b));
    } catch (error) {
        throw new Error(readAxiosError(error, "读取模型失败"));
    }
}

async function requestGeminiImageSingle(config: AiConfig, prompt: string, references: ReferenceImage[], params: ImageRequestParams): Promise<GeneratedImage[]> {
    const body = await createGeminiImageBody(config, prompt, references, params);
    const proxy = usesAccountProxy(config);
    const channel = localChannelForActiveModel(config);
    const nativeBody = proxy ? body : withoutModel(body);
    return requestAndParseImages(
        config,
        references.length ? "/images/edits" : "/images/generations",
        body,
        params.timeoutSeconds,
        () => requestWithTransientRetry(() => withTimeout(params.timeoutSeconds, params.signal, (signal) => fetch(
            proxy ? `/api/v1${references.length ? "/images/edits" : "/images/generations"}` : geminiActionUrl(channel?.baseUrl || config.baseUrl, config.model, "generateContent"),
            { method: "POST", headers: proxy ? aiHeaders(config, "application/json") : geminiDirectHeaders(config), body: JSON.stringify(nativeBody), signal },
        ))),
        async (response) => {
            const payload = await response.json() as Record<string, unknown>;
            const images = parseGeminiImages(payload);
            return { images, responseBody: stringifyLogPayload(payload) };
        },
    );
}

async function createGeminiImageBody(config: AiConfig, prompt: string, references: ReferenceImage[], params: ImageRequestParams) {
    const image = geminiImageSettings(config.model, config.quality, config.size, params.size);
    const parts: Array<Record<string, unknown>> = [{ text: withPromptGuard(config, prompt) }];
    const dataUrls = await Promise.all(references.map(imageToDataUrl));
    parts.push(...dataUrls.map(dataUrlToGeminiInlineData));
    const systemPrompt = (config.systemPrompts.image || config.systemPrompt).trim();
    return {
        model: config.model,
        ...(systemPrompt ? { systemInstruction: { parts: [{ text: systemPrompt }] } } : {}),
        contents: [{ role: "user", parts }],
        generationConfig: {
            responseModalities: ["TEXT", "IMAGE"], imageConfig: image,
            ...(config.imageOutputFormat === "jpeg" ? { responseFormat: { image: { mimeType: "IMAGE_JPEG" } } } : {}),
        },
    };
}

function geminiImageSettings(model: string, quality: string, size: string, resolvedSize?: string) {
    const aspectRatio = normalizeGeminiImageRatio(size);
    const normalizedQuality = quality.trim().toLowerCase();
    const preset = `${size} ${resolvedSize || ""}`.toLowerCase();
    const imageSize = normalizedQuality === "low" ? "1K" : normalizedQuality === "medium" ? "2K" : normalizedQuality === "high" ? "4K" : preset.includes("6272x2688") || preset.includes("3840x2160") || preset.includes("2160x3840") ? "4K" : preset.includes("2048x") || preset.includes("3136x1344") ? "2K" : "";
    return {
        ...(aspectRatio ? { aspectRatio } : {}),
        ...(!model.toLowerCase().includes("2.5") && imageSize ? { imageSize } : {}),
    };
}

function normalizeGeminiImageRatio(value: string) {
    const normalized = value.trim().toLowerCase();
    const exact: Record<string, string> = {
        "1:1": "1:1", "2048x2048": "1:1", "3:2": "3:2", "2:3": "2:3", "4:3": "4:3", "3:4": "3:4",
        "16:9": "16:9", "2048x1152": "16:9", "3840x2160": "16:9", "9:16": "9:16", "1152x2048": "9:16", "2160x3840": "9:16",
        "21:9": "21:9", "3136x1344": "21:9", "6272x2688": "21:9",
    };
    if (exact[normalized]) return exact[normalized];
    if (normalized === "auto") return "";
    const dimensions = normalized.match(/^(\d+)x(\d+)$/);
    if (!dimensions) return "1:1";
    const ratio = Number(dimensions[1]) / Number(dimensions[2]);
    const ratios: Array<[string, number]> = [["1:1", 1], ["3:2", 1.5], ["2:3", 2 / 3], ["4:3", 4 / 3], ["3:4", 3 / 4], ["16:9", 16 / 9], ["9:16", 9 / 16], ["21:9", 21 / 9]];
    return ratios.reduce((best, current) => Math.abs(current[1] - ratio) < Math.abs(best[1] - ratio) ? current : best)[0];
}

function parseGeminiImages(payload: Record<string, unknown>) {
    const candidates = Array.isArray(payload.candidates) ? payload.candidates as Array<Record<string, unknown>> : [];
    const images = candidates.flatMap((candidate) => {
        const content = candidate.content && typeof candidate.content === "object" ? candidate.content as Record<string, unknown> : {};
        const parts = Array.isArray(content.parts) ? content.parts as Array<Record<string, unknown>> : [];
        return parts.flatMap((part) => {
            if (part.thought === true) return [];
            const inlineData = part.inlineData && typeof part.inlineData === "object" ? part.inlineData as Record<string, unknown> : {};
            const data = typeof inlineData.data === "string" ? inlineData.data : "";
            if (!data) return [];
            const mimeType = typeof inlineData.mimeType === "string" ? inlineData.mimeType : IMAGE_MIME;
            return [{ id: nanoid(), dataUrl: normalizeBase64Image(data, mimeType), mimeType: imageMime(mimeType) }];
        });
    });
    if (!images.length) throw new ImageRequestError(geminiErrorMessage(payload, "Gemini 接口没有返回图片"), payload);
    return images;
}

async function requestGeminiText(config: AiConfig, messages: ChatCompletionMessage[], onDelta: (text: string) => void, signal?: AbortSignal) {
    const body = await createGeminiTextBody(config, withSystemMessage(config, messages));
    const proxy = usesAccountProxy(config);
    const channel = localChannelForActiveModel(config);
    const response = await fetch(proxy ? "/api/v1/chat/completions" : geminiActionUrl(channel?.baseUrl || config.baseUrl, config.model, "streamGenerateContent"), {
        method: "POST",
        headers: proxy ? { ...aiHeaders(config, "application/json"), ...(signal ? { "X-Canvas-Node-Request": "true" } : {}) } : geminiDirectHeaders(config),
        body: JSON.stringify(proxy ? body : withoutModel(body)),
        signal,
    });
    if (!response.ok) {
        const error = await fetchErrorDetail(response, "请求失败");
        throw new ImageRequestError(error.message, error.detail);
    }
    let answer = "";
    await readJsonServerSentEvents(response, (event) => {
        const candidates = Array.isArray(event.candidates) ? event.candidates as Array<Record<string, unknown>> : [];
        const delta = candidates.flatMap((candidate) => {
            const content = candidate.content && typeof candidate.content === "object" ? candidate.content as Record<string, unknown> : {};
            return Array.isArray(content.parts) ? content.parts as Array<Record<string, unknown>> : [];
        }).map((part) => typeof part.text === "string" ? part.text : "").join("");
        if (delta) {
            answer += delta;
            onDelta(answer);
        }
    });
    refreshRemoteUser(config);
    return answer || "没有返回内容";
}

async function createGeminiTextBody(config: AiConfig, messages: ChatCompletionMessage[]) {
    const systemParts: Array<{ text: string }> = [];
    const contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [];
    for (const message of messages) {
        if (message.role === "system") {
            const text = typeof message.content === "string" ? message.content : message.content.filter((part) => part.type === "text").map((part) => part.type === "text" ? part.text : "").join("\n");
            if (text.trim()) systemParts.push({ text });
            continue;
        }
        const parts: Array<Record<string, unknown>> = [];
        for (const part of typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content) {
            if (part.type === "text") parts.push({ text: part.text });
            else parts.push(dataUrlToGeminiInlineData(await imageToDataUrl({ dataUrl: part.image_url.url, url: part.image_url.url })));
        }
        contents.push({ role: message.role === "assistant" ? "model" : "user", parts });
    }
    return { model: config.model, stream: true, ...(systemParts.length ? { systemInstruction: { parts: systemParts } } : {}), contents };
}

async function fetchGeminiModels(baseUrl: string, apiKey: string) {
    const result: string[] = [];
    let pageToken = "";
    do {
        const url = new URL(`${normalizeGeminiBaseUrl(baseUrl)}/v1beta/models`);
        if (pageToken) url.searchParams.set("pageToken", pageToken);
        const response = await fetch(url, { headers: { "x-goog-api-key": apiKey } });
        if (!response.ok) throw new Error(geminiErrorMessage(await response.json().catch(() => ({})), `读取模型失败（${response.status}）`));
        const payload = await response.json() as { models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>; nextPageToken?: string };
        for (const item of payload.models || []) {
            const name = item.name?.replace(/^models\//, "") || "";
            const methods = item.supportedGenerationMethods || [];
            if (name && !/embed|embedding/i.test(name) && (methods.includes("generateContent") || methods.includes("predictLongRunning") || /^(veo-|imagen-)/i.test(name))) result.push(name);
        }
        pageToken = payload.nextPageToken || "";
    } while (pageToken);
    if (!result.length) throw new Error("Gemini 模型列表为空");
    return Array.from(new Set(result)).sort((a, b) => a.localeCompare(b));
}

function withoutModel<T extends { model: string; stream?: boolean }>(body: T) {
    const { model: _model, stream: _stream, ...nativeBody } = body;
    return nativeBody;
}
function isAgnesImageModel(model: string) {
    const m = model.toLowerCase().replace(/[\s_]+/g, "-");
    return m.startsWith("agnes-image") || m.startsWith("agens-image");
}

function isAgnesImage21Model(model: string) {
    const m = model.toLowerCase().replace(/[\s_]+/g, "-");
    return m.startsWith("agnes-image-2.1") || m.startsWith("agnes-image-2.5");
}

function normalizeAgnesImage21Ratio(value: string) {
    const ratio = value.trim().toLowerCase();
    if (["1:1", "3:4", "4:3", "16:9", "9:16", "2:3", "3:2", "21:9"].includes(ratio)) {
        return ratio;
    }
    if (ratio === "2048x2048") return "1:1";
    if (ratio === "2048x1152" || ratio === "3840x2160") return "16:9";
    if (ratio === "1152x2048" || ratio === "2160x3840") return "9:16";
    if (ratio === "3136x1344" || ratio === "6272x2688") return "21:9";
    return "1:1";
}

function applyAgnesImageSize(
    body: Record<string, unknown>,
    config: AiConfig,
    params: ImageRequestParams,
) {
    if (!isAgnesImage21Model(config.model)) {
        if (params.size) body.size = params.size;
        return;
    }
    body.size = ({
        auto: "1K",
        low: "2K",
        medium: "3K",
        high: "4K",
    } as Record<string, string>)[params.quality] || "1K";
    body.ratio = normalizeAgnesImage21Ratio(config.size);
}

async function appendImageEditReferences(form: FormData, config: AiConfig, references: ReferenceImage[]) {
    const apimart = channelProtocolForConfig(config) === "apimart";
    const items = await Promise.all(references.map(async (image) => {
        if (apimart) {
            if (image.dataUrl?.startsWith("server:")) image = { ...image, storageKey: image.storageKey || image.dataUrl, dataUrl: "" };
            let url = publicHttpUrl(image.url, true) || publicHttpUrl(image.dataUrl, true);
            if (!url && image.storageKey?.startsWith("server:") && !image.storageKey.startsWith("server:webdav:")) {
                const info = await getStorageObjectInfo(image.storageKey.slice("server:".length)).catch(() => null);
                if (info && !info.direct) url = publicHttpUrl(info.publicUrl, true);
            }
            if (url) return url;
        }
        const dataUrl = await imageToDataUrl(image);
        if (apimart && !dataUrl) throw new ImageRequestError("读取参考图失败");
        return { file: dataUrlToFile({ ...image, dataUrl }), dataUrl };
    }));
    if (form.has("_canvas_endpoint") && items.some((item) => typeof item === "string") && items.some((item) => typeof item !== "string")) {
        return items.map((item) => {
            if (typeof item === "string") return { url: item };
            const raw = (item.dataUrl.split(",", 2)[1] || "").replace(/\s+/g, "");
            return { url: `data:${imageMime(item.file.type) || "image/png"};base64,${raw.padEnd(Math.ceil(raw.length / 4) * 4, "=")}` };
        });
    }
    items.forEach((item) => form.append(items.length > 1 ? "image[]" : "image", typeof item === "string" ? item : item.file));
}

function publicHttpUrl(value?: string, apimart = false) {
    if (!value || value.startsWith("blob:") || value.startsWith("data:")) return "";
    try {
        const url = new URL(value, typeof window === "undefined" ? undefined : window.location.origin);
        if (!["http:", "https:"].includes(url.protocol)) return "";
        if (["localhost", "127.0.0.1", "::1"].includes(url.hostname)) return "";
        if (apimart) {
            const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
            if (!/^https?:\/\//i.test(value.trim()) || url.username || url.password || isLocalNetworkHost(host)) return "";
            if (!/[.:]/.test(host) || host.endsWith(".internal") || /^0\.\d+\.\d+\.\d+$/.test(host) || host === "::" || host.startsWith("::ffff:")) return "";
            if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(host)) return "";
        }
        return url.href;
    } catch {
        return "";
    }
}

async function requestAgnesImageEdit(config: AiConfig & { seedIndex?: number; seedCount?: number }, prompt: string, references: ReferenceImage[], params: ImageRequestParams): Promise<GeneratedImage[]> {
    const mime = IMAGE_MIME;

    // 获取所有参考图的公共 HTTP 链接或降级为 base64 数组，完美对齐 extra_body.image
    const imageUrls = await Promise.all(
        references.map(async (ref) => {
            const resolvedUrl = await resolveImageUrl(ref.storageKey, "");
            for (const url of [ref.dataUrl, ref.url, resolvedUrl]) {
                const publicUrl = publicHttpUrl(url);
                if (publicUrl) return publicUrl;
            }
            return imageToDataUrl(ref);
        })
    );

    const body: Record<string, unknown> = {
        model: config.model,
        prompt: withPromptGuard(config, withSystemPrompt(config, prompt)),
        extra_body: {
            image: imageUrls, // 👈 核心对齐：官方文档参考图参数 extra_body.image 数组
        },
    };
    applyAgnesImageSize(body, config, params);

    return requestAndParseImages(
        config,
        "/images/generations", // 核心对齐：官方图生图同样使用 /images/generations 接口
        body,
        params.timeoutSeconds,
        () =>
            requestWithTransientRetry(() =>
                withTimeout(params.timeoutSeconds, params.signal, (signal) =>
                    fetch(aiApiUrl(config, "/images/generations"), {
                        method: "POST",
                        headers: aiHeaders(config, "application/json"),
                        body: JSON.stringify(body),
                        signal,
                    }),
                ),
            ),
        async (response) => {
            if (config.streamImages && isEventStreamResponse(response)) {
                const images = await parseImagesStreamResponse(response, mime);
                return { images, responseBody: summarizeGeneratedImages(images, "event-stream") };
            }
            const payload = (await response.json()) as ImageApiResponse;
            const images = parseImagePayload(payload, mime);
            return { images, responseBody: stringifyLogPayload(payload) };
        },
    );
}

export async function listCanvasImageTasks(config: AiConfig, sources: Array<"image-workbench" | "workflow" | "canvas"> = []) {
    if (!usesAccountProxy(config)) return [];
    const query = sources.length ? `?${sources.map((source) => `source=${encodeURIComponent(source)}`).join("&")}` : "";
    const response = await fetch(`/api/v1/canvas/image-tasks${query}`, {
        headers: aiHeaders(config),
    });
    if (!response.ok) {
        const error = await fetchErrorDetail(response, "读取图片任务失败");
        throw new ImageRequestError(error.message, error.detail);
    }
    const payload = (await response.json()) as { code?: number; msg?: string; data?: CanvasImageTask[] };
    if (payload.code !== 0 || !Array.isArray(payload.data)) throw new ImageRequestError(payload.msg || "读取图片任务失败", payload);
    return payload.data;
}

export async function batchCanvasImageTaskStatus(config: AiConfig, ids: string[]) {
    const token = useUserStore.getState().token;
    const taskIds = Array.from(new Set(ids.map((id) => id.trim()).filter(Boolean)));
    if (!usesAccountProxy(config) || !taskIds.length) return [];
    const response = await fetch("/api/v1/canvas/image-tasks/status", {
        method: "POST",
        headers: aiHeaders(config, "application/json"),
        body: JSON.stringify({ ids: taskIds }),
    });
    if (!response.ok) {
        const error = await fetchErrorDetail(response, "读取图片任务失败");
        throw new ImageRequestError(error.message, error.detail);
    }
    const payload = (await response.json()) as { code?: number; msg?: string; data?: CanvasImageTask[] };
    if (payload.code !== 0 || !Array.isArray(payload.data)) throw new ImageRequestError(payload.msg || "读取图片任务失败", payload);
    if (token !== useUserStore.getState().token) return [];
    return Promise.all(payload.data.map((task) => syncCanvasImageTask(task)));
}

export async function deleteCanvasImageTask(config: AiConfig, task?: CanvasImageTask | null) {
    if (!usesAccountProxy(config) || !task?.id) return;
    const response = await fetch(`/api/v1/canvas/image-tasks/${encodeURIComponent(task.id)}`, {
        method: "DELETE",
        headers: aiHeaders(config),
    });
    if (!response.ok) {
        const error = await fetchErrorDetail(response, "删除图片任务失败");
        throw new ImageRequestError(error.message, error.detail);
    }
    const payload = (await response.json()) as { code?: number; msg?: string };
    if (payload.code !== 0) throw new ImageRequestError(payload.msg || "删除图片任务失败", payload);
}
