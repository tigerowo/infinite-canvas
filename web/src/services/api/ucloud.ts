import { nanoid } from "nanoid";
import { normalizeGlmTtsSpeed } from "@/lib/audio-generation";
import { dataUrlToFile, readFileAsDataUrl, readImageMeta } from "@/lib/image-utils";
import { resolveMediaUrl } from "@/services/file-storage";
import { imageToDataUrl } from "@/services/image-storage";
import { channelIdForActiveModel, channelProtocolForConfig, localChannelForActiveModel, type AiConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio } from "@/types/media";
import { requestDirectJSON } from "./direct-ai";
import { asRecord, firstHTTPURL, readDirectError, readPath, readString } from "./protocols/shared";
import type { DirectProtocolAdapter } from "./protocols/types";

type UCloudImageBody = {
    model: string; prompt: string; aspect_ratio: string; resolution: string;
    images: Array<{ url: string; width: number; height: number }>;
};

export type UCloudTtsVoice = { voice_id: string; kind: "preset" | "custom"; name: string };
const UCLOUD_TTS_LANGUAGES = [
    { value: "ZH", label: "中文" }, { value: "EN", label: "英文" }, { value: "JA", label: "日文" }, { value: "ES", label: "西班牙文" }, { value: "AR", label: "阿拉伯文" },
];
export function ucloudTtsLanguageOptions(model?: string) {
    return model?.trim().toLowerCase() === "indextts2" ? UCLOUD_TTS_LANGUAGES.slice(0, 2) : UCLOUD_TTS_LANGUAGES;
}
const ucloudVoiceCache = new Map<string, Promise<UCloudTtsVoice[]>>();
const audioExtByMime: Record<string, [string, string]> = {
    "audio/wav": ["audio/wav", ".wav"], "audio/x-wav": ["audio/wav", ".wav"], "audio/wave": ["audio/wav", ".wav"], "audio/vnd.wave": ["audio/wav", ".wav"],
    "audio/mpeg": ["audio/mpeg", ".mp3"], "audio/mp3": ["audio/mpeg", ".mp3"], "audio/flac": ["audio/flac", ".flac"], "audio/x-flac": ["audio/flac", ".flac"],
    "audio/ogg": ["audio/ogg", ".ogg"], "audio/mp4": ["audio/mp4", ".m4a"], "audio/x-m4a": ["audio/mp4", ".m4a"], "audio/m4a": ["audio/mp4", ".m4a"],
};
const audioExtBySuffix: Record<string, [string, string]> = { wav: ["audio/wav", ".wav"], mp3: ["audio/mpeg", ".mp3"], flac: ["audio/flac", ".flac"], ogg: ["audio/ogg", ".ogg"], m4a: ["audio/mp4", ".m4a"] };

export function isUCloudAudioConfig(config: AiConfig, model = config.model || config.audioModel) {
    return channelProtocolForConfig({ ...config, model, audioModel: model }) === "ucloud";
}

export function normalizeUCloudTtsLanguage(value?: string, model?: string) {
    const code = (value || "").trim().toUpperCase();
    return ucloudTtsLanguageOptions(model).some((item) => item.value === code) ? code : "ZH";
}

const UCLOUD_ASPECT_RATIOS = [
    ["1:1", 1], ["4:3", 4 / 3], ["3:4", 3 / 4], ["3:2", 3 / 2], ["2:3", 2 / 3],
    ["16:9", 16 / 9], ["9:16", 9 / 16], ["21:9", 21 / 9], ["5:4", 5 / 4], ["4:5", 4 / 5],
] as const;

export function readUCloudError(payload: unknown) {
    const root = asRecord(payload);
    if (root.RetCode != null && Number(root.RetCode) !== 0) return readString(root.Message) || "UCloud 请求失败";
    return readString(root.error) || readDirectError(payload);
}

const ucloudImageProtocol: Omit<DirectProtocolAdapter, "readCreatedVideoStatus" | "readVideoPoll"> = {
    pollPath: (id) => encodeURIComponent(id),
    readTaskId: (payload) => readString(readPath(payload, "task_id")),
    readError: readUCloudError,
    readImagePoll(payload) {
        const status = readString(readPath(payload, "task.status"));
        const done = status === "succeeded";
        const url = done ? firstHTTPURL(readPath(payload, "task.output_url")) : "";
        const error = ["failed", "cancelled", "blocked"].includes(status)
            ? readString(readPath(payload, "task.error_message")) || "UCloud 任务失败"
            : done || ["moderating", "prompt_queued", "prompt_optimizing", "queued", "generating", "uploading"].includes(status) ? "" : "UCloud 任务状态无效";
        return { done, urls: url ? [url] : [], error };
    },
    readAudioPoll(payload) {
        const { done, urls, error } = ucloudImageProtocol.readImagePoll(payload);
        return { done, url: urls[0] || "", error: error || (done && !urls[0] ? "UCloud 音频任务完成但未返回音频地址" : "") };
    },
};

export async function createUCloudImageBody(config: AiConfig, prompt: string, references: ReferenceImage[], resolution: string): Promise<UCloudImageBody> {
    const normalized = config.size.trim().toLowerCase();
    const match = normalized.match(/^([1-9]\d*)x([1-9]\d*)$/);
    const aspectRatio = !normalized || normalized === "auto" || normalized === "adaptive"
        ? "1:1"
        : match
            ? UCLOUD_ASPECT_RATIOS.reduce((best, cur) => Math.abs(cur[1] - Number(match[1]) / Number(match[2])) < Math.abs(best[1] - Number(match[1]) / Number(match[2])) ? cur : best)[0]
            : normalized;
    const images = await Promise.all(references.map(async (reference) => {
        const url = await imageToDataUrl(reference);
        const { width, height } = await readImageMeta(url);
        return { url, width, height };
    }));
    return { model: config.model, prompt, aspect_ratio: aspectRatio, resolution, images };
}

export async function prepareUCloudDirectImage(config: AiConfig, body: Record<string, unknown> | FormData, timeoutMs: number, signal?: AbortSignal) {
    const channel = localChannelForActiveModel(config);
    if (!channel?.baseUrl || !channel.apiKey.trim()) throw new Error("请先填写渠道地址和 API Key");
    if (body instanceof FormData) throw new Error("UCloud 图片请求须使用 JSON");
    const input = body as UCloudImageBody;
    const baseUrl = channel.baseUrl.trim().replace(/\/+$/, "");
    const requestSignal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
    const references = [];
    for (const image of input.images) {
        const file = dataUrlToFile({ id: "", name: "reference", type: "", dataUrl: image.url });
        const meta = { file_name: file.name, content_type: file.type, file_size: file.size };
        const upload = asRecord(await requestDirectJSON(ucloudImageProtocol, baseUrl + "/image/v1/upload_urls", channel.apiKey, "application/json", meta, undefined, requestSignal));
        if (["object_key", "upload_url", "authorization", "bucket", "region"].some((key) => !readString(upload[key]))) throw new Error("UCloud 未返回完整上传信息");
        const response = await fetch(readString(upload.upload_url), {
            method: "PUT", body: file, signal: requestSignal,
            headers: { "Content-Type": file.type, Authorization: readString(upload.authorization), bucket: readString(upload.bucket), ufile_indicated_region: readString(upload.region) },
        });
        if (!response.ok) throw new Error(`参考图上传失败：HTTP ${response.status}`);
        const asset = await requestDirectJSON(ucloudImageProtocol, baseUrl + "/image/v1/assets", channel.apiKey, "application/json", { ...meta, object_key: upload.object_key, width: image.width, height: image.height }, undefined, requestSignal);
        const id = readString(readPath(asset, "reference.asset_id"));
        if (!id) throw new Error("UCloud 未返回参考图素材 ID");
        references.push({ asset_id: id });
    }
    return {
        plan: { url: baseUrl + "/image/v1/tasks", contentType: "application/json", protocol: undefined },
        requestBody: {
            model: input.model,
            prompt: input.prompt,
            aspect_ratio: input.aspect_ratio,
            resolution: input.resolution,
            ...(references.length ? { reference_images: references } : {}),
        },
        apiKey: channel.apiKey,
        protocol: ucloudImageProtocol,
        createHeaders: { "Idempotency-Key": nanoid() },
    };
}

export function fetchUCloudTtsVoices(config: AiConfig, model: string): Promise<UCloudTtsVoice[]> {
    const requestConfig = { ...config, model, audioModel: model };
    const token = useUserStore.getState().token;
    const proxy = config.channelMode === "remote" || (config.channelMode === "local" && Boolean(token));
    const channel = localChannelForActiveModel(requestConfig);
    const channelId = channelIdForActiveModel(requestConfig);
    if (!proxy && (!channel?.baseUrl?.trim() || !channel.apiKey.trim())) return Promise.reject(new Error("请先填写渠道地址和 API Key"));
    const key = `${proxy ? "proxy" : channel?.baseUrl || ""}|${channelId}|${model}|${proxy ? token : channel?.apiKey || config.apiKey}`;
    const existing = ucloudVoiceCache.get(key);
    if (existing) return existing;

    const headers: Record<string, string> = proxy
        ? { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(channelId ? { [config.channelMode === "remote" ? "X-Model-Channel-ID" : "X-User-Model-Channel-ID"]: channelId } : {}) }
        : { Authorization: `Bearer ${channel?.apiKey || config.apiKey}` };
    const load = async (kind: "preset" | "custom") => {
        const url = proxy ? `/api/v1/tts/voices?model=${encodeURIComponent(model)}&kind=${kind}` : `${(channel?.baseUrl || config.baseUrl).trim().replace(/\/+$/, "")}/audio/v1/voices?kind=${kind}`;
        const response = await fetch(url, { headers });
        const payload = await response.json().catch(() => ({}));
        const err = readUCloudError(payload);
        if (!response.ok || err) throw new Error(err || `音色读取失败：${response.status}`);
        return (Array.isArray(asRecord(payload).items) ? asRecord(payload).items as unknown[] : []).map((item) => {
            const row = asRecord(item);
            return { voice_id: readString(row.voice_id), kind: readString(row.kind) === "custom" ? "custom" as const : kind, name: readString(row.name) || readString(row.voice_id) };
        }).filter((item) => Boolean(item.voice_id));
    };
    const request = Promise.allSettled([load("preset"), load("custom")]).then(([preset, custom]) => {
        if (preset.status === "rejected" && custom.status === "rejected") throw preset.reason;
        return [...(preset.status === "fulfilled" ? preset.value : []), ...(custom.status === "fulfilled" ? custom.value : [])];
    }).catch((error) => { ucloudVoiceCache.delete(key); throw error; });
    ucloudVoiceCache.set(key, request);
    return request;
}

export async function createUCloudAudioBody(config: AiConfig, model: string, prompt: string, referenceAudio?: ReferenceAudio) {
    const instructions = config.audioInstructions.trim();
    const body: Record<string, unknown> = {
        model, text: prompt, language: normalizeUCloudTtsLanguage(config.ucloudTtsLanguage, model), speed: Number(normalizeGlmTtsSpeed(config.ucloudTtsSpeed)),
        ...(instructions ? { auto_emotion: false, emotion_description: instructions } : {}),
    };
    if (referenceAudio) {
        const url = await resolveMediaUrl(referenceAudio.storageKey, referenceAudio.url);
        if (!url) throw new Error("参考音频不可用");
        const response = await fetch(url);
        if (!response.ok) throw new Error(`读取参考音频失败（${response.status}）`);
        const rawBlob = await response.blob();
        const mimeKey = (rawBlob.type || referenceAudio.type || "").trim().toLowerCase().split(";")[0];
        const suffix = (referenceAudio.name || "").trim().toLowerCase().match(/\.(wav|mp3|flac|ogg|m4a)$/)?.[1];
        const [contentType, ext] = audioExtByMime[mimeKey] || (suffix && audioExtBySuffix[suffix]) || ["audio/wav", ".wav"];
        const file = new File([rawBlob], `reference${ext}`, { type: contentType });
        const durationMs = referenceAudio.durationMs && referenceAudio.durationMs > 0 ? Math.round(referenceAudio.durationMs) : await new Promise<number>((resolve) => {
            const objectUrl = URL.createObjectURL(file);
            const audio = document.createElement("audio");
            let settled = false;
            const finish = (ms: number) => { if (settled) return; settled = true; URL.revokeObjectURL(objectUrl); resolve(ms); };
            audio.onloadedmetadata = () => finish(Number.isFinite(audio.duration) && audio.duration > 0 ? Math.round(audio.duration * 1000) : 0);
            audio.onerror = () => finish(0);
            window.setTimeout(() => finish(0), 5000);
            audio.preload = "metadata";
            audio.src = objectUrl;
        });
        return { ...body, reference_audio: { url: await readFileAsDataUrl(file, "读取参考音频失败"), file_name: file.name, content_type: contentType, duration_ms: durationMs } };
    }
    const voiceValue = (config.ucloudTtsVoice || "").trim();
    if (voiceValue.startsWith("preset:") || voiceValue.startsWith("custom:")) {
        const [source, ...rest] = voiceValue.split(":");
        if (rest.join(":").trim()) return { ...body, voice: { source, voice_id: rest.join(":").trim() } };
    }
    const voices = await fetchUCloudTtsVoices(config, model);
    if (!voices.length) throw new Error("未找到可用的 UCloud 音色，请先选择音色或连接参考音频");
    return { ...body, voice: { source: voices[0].kind, voice_id: voices[0].voice_id } };
}

export async function prepareUCloudDirectAudio(config: AiConfig, body: Record<string, unknown> | FormData, timeoutMs: number, signal?: AbortSignal) {
    const channel = localChannelForActiveModel(config);
    if (!channel?.baseUrl || !channel.apiKey.trim()) throw new Error("请先填写渠道地址和 API Key");
    if (body instanceof FormData) throw new Error("UCloud 音频请求须使用 JSON");
    const baseUrl = channel.baseUrl.trim().replace(/\/+$/, "");
    const requestSignal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
    const { reference_audio: ref, ...requestBody } = body as Record<string, unknown> & { reference_audio?: { url: string; file_name: string; content_type: string; duration_ms: number } };
    if (ref?.url) {
        const blob = await (await fetch(ref.url)).blob();
        const meta = { file_name: ref.file_name, content_type: ref.content_type, file_size: blob.size };
        const upload = asRecord(await requestDirectJSON(ucloudImageProtocol, baseUrl + "/audio/v1/upload_urls", channel.apiKey, "application/json", meta, undefined, requestSignal));
        const objectKey = readString(upload.object_key), uploadUrl = readString(upload.upload_url);
        if (!objectKey || !uploadUrl) throw new Error("UCloud 未返回完整音频上传信息");
        const put = await fetch(uploadUrl, { method: "PUT", body: blob, headers: { "Content-Type": ref.content_type }, signal: requestSignal });
        if (!put.ok) throw new Error(`参考音频上传失败：HTTP ${put.status}`);
        const asset = await requestDirectJSON(ucloudImageProtocol, baseUrl + "/audio/v1/assets", channel.apiKey, "application/json", { ...meta, object_key: objectKey, duration_ms: ref.duration_ms }, undefined, requestSignal);
        const id = readString(readPath(asset, "asset.asset_id"));
        if (!id) throw new Error("UCloud 未返回参考音频素材 ID");
        requestBody.voice = { source: "asset", asset_id: id };
    }
    return {
        plan: { url: baseUrl + "/audio/v1/speech/jobs", contentType: "application/json", protocol: undefined },
        requestBody, apiKey: channel.apiKey, protocol: ucloudImageProtocol, createHeaders: { "Idempotency-Key": nanoid() },
    };
}
