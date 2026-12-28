import axios from "axios";
import { nanoid } from "nanoid";
import { executeParameterTranslation, findParameterTranslation, translationBody, translationHeaders, translationMediaAddress, type TranslationInput } from "./channel-parameter-translation";

import { audioMimeType, isGlmTtsModel, normalizeAudioFormatValue, normalizeAudioSpeedValue, normalizeAudioVoiceValue, normalizeGlmTtsFormat, normalizeGlmTtsSpeed, normalizeGlmTtsVoice } from "@/lib/audio-generation";
import { isAutoDLConfig } from "@/lib/autodl";
import { isGrok2APITtsConfig, normalizeGrokTtsFormat, normalizeGrokTtsLanguage, normalizeGrokTtsSpeed, type GrokTtsVoice } from "@/lib/grok-tts";
import { isMimoPresetTtsModel, isMimoTtsModel, isMimoVoiceCloneModel, isMimoVoiceDesignModel, normalizeMimoTtsFormat, normalizeMimoTtsVoice } from "@/lib/mimo-tts";
import { modelChannelAttributionHeaders } from "@/lib/model-channel";
import { geminiActionUrl, geminiDirectHeaders, geminiErrorMessage, isGeminiConfig, isGeminiTtsModel } from "@/lib/gemini";
import { geminiPcmBase64ToWav, normalizeGeminiTtsVoice } from "@/lib/gemini-tts";
import { isMiniMaxTtsConfig, normalizeMiniMaxTtsFormat, normalizeMiniMaxTtsSpeed, normalizeMiniMaxTtsVoice, type MiniMaxTtsVoice } from "@/lib/minimax-tts";
import { resolveMediaUrl, uploadMediaFile, uploadRemoteMediaToServer, type UploadedFile } from "@/services/file-storage";
import { autoSyncToCloud } from "@/services/image-storage";
import { buildApiUrl, channelIdForActiveModel, channelProtocolForConfig, localChannelForActiveModel, type AiConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import type { ReferenceAudio } from "@/types/media";
import { tokenDanceGatewayURL } from "./protocols/tokendance";
import { createUCloudAudioBody, isUCloudAudioConfig } from "./ucloud";

export type CanvasAudioTask = {
    id: string;
    status: "queued" | "processing" | "completed" | "failed" | string;
    progress?: number;
    url?: string;
    audio_url?: string;
    storageKey?: string;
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
export type CanvasAudioTaskOptions = { nodeId?: string; sourceId?: string; clientTaskId?: string; signal?: AbortSignal; onServerTask?: () => void };

type MiMoAudioResponse = { choices?: Array<{ message?: { audio?: { data?: string } } }> };
type GeminiAudioResponse = { candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { data?: string; mimeType?: string } }> } }>; error?: { message?: string }; promptFeedback?: { blockReason?: string } };
type MiniMaxAudioResponse = { data?: { audio?: string }; base_resp?: { status_code?: number; status_msg?: string } };
type MiniMaxVoicesResponse = { code?: number; msg?: string; system_voice?: MiniMaxTtsVoice[]; base_resp?: { status_code?: number; status_msg?: string } };
const grokTtsVoiceRequests = new Map<string, Promise<GrokTtsVoice[]>>();
const miniMaxTtsVoiceRequests = new Map<string, Promise<MiniMaxTtsVoice[]>>();

function usesAccountProxy(config: AiConfig) {
    const token = useUserStore.getState().token;
    return config.channelMode === "remote" || (config.channelMode === "local" && Boolean(token));
}

function aiApiUrl(config: AiConfig, path: string) {
    if (usesAccountProxy(config)) return `/api/v1${path}`;
    const channel = localChannelForActiveModel(config);
    return buildApiUrl(channel?.baseUrl || config.baseUrl, path);
}

function aiHeaders(config: AiConfig) {
    const token = useUserStore.getState().token;
    if (config.channelMode === "remote") {
        return {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...(channelIdForActiveModel(config) ? { "X-Model-Channel-ID": channelIdForActiveModel(config) } : {}),
            "Content-Type": "application/json",
        };
    }
    if (token) {
        return {
            Authorization: `Bearer ${token}`,
            ...(channelIdForActiveModel(config) ? { "X-User-Model-Channel-ID": channelIdForActiveModel(config) } : {}),
            "Content-Type": "application/json",
        };
    }
    if (isGeminiConfig(config)) return geminiDirectHeaders(config);
    return {
        Authorization: `Bearer ${localChannelForActiveModel(config)?.apiKey || config.apiKey}`,
        ...modelChannelAttributionHeaders(channelProtocolForConfig(config)),
        "Content-Type": "application/json",
    };
}

function refreshRemoteUser(config: AiConfig) {
    if (usesAccountProxy(config)) void useUserStore.getState().hydrateUser();
}

export function fetchGrokTtsVoices(config: AiConfig, model: string) {
    const requestConfig = { ...config, model, audioModel: model };
    const requestKey = `${aiApiUrl(requestConfig, "/tts/voices")}|${channelIdForActiveModel(requestConfig)}|${model}`;
    const existing = grokTtsVoiceRequests.get(requestKey);
    if (existing) return existing;

    const request = axios.get<{ voices?: GrokTtsVoice[] }>(aiApiUrl(requestConfig, "/tts/voices"), { headers: aiHeaders(requestConfig), params: { model } })
        .then((response) => Array.isArray(response.data.voices) ? response.data.voices.filter((voice) => Boolean(voice.voice_id)) : [])
        .finally(() => grokTtsVoiceRequests.delete(requestKey));
    grokTtsVoiceRequests.set(requestKey, request);
    return request;
}

export function fetchMiniMaxTtsVoices(config: AiConfig, model: string) {
    const requestConfig = { ...config, model, audioModel: model };
    const proxy = usesAccountProxy(requestConfig);
    const channel = localChannelForActiveModel(requestConfig);
    const url = proxy ? "/api/v1/tts/voices" : buildApiUrl(channel?.baseUrl || config.baseUrl, "/get_voice");
    const requestKey = `${url}|${channelIdForActiveModel(requestConfig)}|${model}`;
    const existing = miniMaxTtsVoiceRequests.get(requestKey);
    if (existing) return existing;

    const request = (proxy
        ? axios.get<MiniMaxVoicesResponse>(url, { headers: aiHeaders(requestConfig), params: { model } })
        : axios.post<MiniMaxVoicesResponse>(url, { voice_type: "system" }, { headers: aiHeaders(requestConfig) }))
        .then((response) => {
            if (response.data.code) throw new Error(response.data.msg || "MiniMax 音色读取失败");
            if (response.data.base_resp?.status_code) throw new Error(response.data.base_resp.status_msg || "MiniMax 音色读取失败");
            return Array.isArray(response.data.system_voice) ? response.data.system_voice.filter((voice) => Boolean(voice.voice_id?.trim())) : [];
        })
        .catch((error) => { miniMaxTtsVoiceRequests.delete(requestKey); throw error; });
    miniMaxTtsVoiceRequests.set(requestKey, request);
    return request;
}

export async function requestAudioGeneration(config: AiConfig, prompt: string, referenceAudio?: ReferenceAudio, signal?: AbortSignal): Promise<Blob> {
    const model = (config.model || config.audioModel).trim();
	const translation = await findParameterTranslation({...config,model});
	if (translation) {
		const result = await executeParameterTranslation({...config,model},translation,await audioTranslationInput(config,model,prompt,referenceAudio),signal);
		refreshRemoteUser(config);
		const response = await fetch(result.urls[0], { signal });
		if (!response.ok) throw new Error("读取生成音频失败");
		return response.blob();
	}
    assertAudioConfig(config, model);

    try {
        if (isGeminiTtsModel(model) && isGeminiConfig(config, model)) {
            if (referenceAudio) throw new Error("Gemini TTS 不支持参考音频");
            const nativeBody = buildGeminiTtsRequest(config, prompt);
            const body = usesAccountProxy(config) ? { model, ...nativeBody } : nativeBody;
            const channel = localChannelForActiveModel(config);
            const response = await axios.post<GeminiAudioResponse>(
                usesAccountProxy(config) ? "/api/v1/audio/speech" : geminiActionUrl(channel?.baseUrl || config.baseUrl, model, "generateContent"),
                body,
                { headers: usesAccountProxy(config) ? { ...aiHeaders(config), ...(signal ? { "X-Canvas-Node-Request": "true" } : {}) } : geminiDirectHeaders(config), signal },
            );
            refreshRemoteUser(config);
            return decodeGeminiAudio(response.data);
        }
        if (!usesAccountProxy(config) && isMiniMaxTtsConfig(config, model)) {
            if (referenceAudio) throw new Error("MiniMax TTS 不支持参考音频");
            const requestConfig = { ...config, model, audioModel: model };
            const channel = localChannelForActiveModel(requestConfig);
            const baseUrl = channel?.baseUrl || config.baseUrl;
            const url = channelProtocolForConfig(requestConfig) === "tokendance"
                ? tokenDanceGatewayURL(baseUrl, "/minimax/v1/t2a_v2")
                : buildApiUrl(baseUrl, "/t2a_v2");
            const response = await axios.post<MiniMaxAudioResponse>(
                url,
                {
                    model,
                    text: prompt,
                    stream: false,
                    output_format: "hex",
                    voice_setting: {
                        voice_id: normalizeMiniMaxTtsVoice(requestConfig.miniMaxTtsVoice),
                        speed: Number(normalizeMiniMaxTtsSpeed(requestConfig.miniMaxTtsSpeed)),
                        vol: 1,
                        pitch: 0,
                    },
                    audio_setting: {
                        sample_rate: 32000,
                        bitrate: 128000,
                        format: normalizeMiniMaxTtsFormat(requestConfig.miniMaxTtsFormat),
                        channel: 1,
                    },
                },
                { headers: aiHeaders(requestConfig), signal },
            );
            return decodeMiniMaxAudio(response.data, normalizeMiniMaxTtsFormat(requestConfig.miniMaxTtsFormat));
        }
        if (isMimoTtsModel(model) && !usesAccountProxy(config)) {
            const format = normalizeMimoTtsFormat(config.mimoTtsFormat);
            const body = await buildMiMoNativeRequest(config, model, prompt, referenceAudio);
            const response = await axios.post<MiMoAudioResponse>(aiApiUrl(config, "/chat/completions"), body, { headers: aiHeaders(config), signal });
            return decodeMiMoAudio(response.data, format);
        }

        const format = audioResponseFormat(config, model);
        const body = await buildAudioSpeechRequest(config, model, prompt, referenceAudio);
        const response = await axios.post<Blob>(aiApiUrl(config, "/audio/speech"), body, { headers: aiHeaders(config), responseType: "blob", signal });
        await assertAudioBlob(response.data);
        refreshRemoteUser(config);
        return response.data.type.startsWith("audio/") ? response.data : new Blob([response.data], { type: audioMimeType(format) });
    } catch (error) {
        throw new Error(readAxiosError(error, "音频生成失败"));
    }
}

export async function storeGeneratedAudio(blob: Blob, format = "mp3"): Promise<UploadedFile> {
    const audio = blob.type.startsWith("audio/") ? blob : new Blob([blob], { type: audioMimeType(format) });
    return uploadMediaFile(audio, "audio");
}

export async function createCanvasAudioTask(config: AiConfig, prompt: string, options: CanvasAudioTaskOptions = {}, referenceAudio?: ReferenceAudio): Promise<CanvasAudioTask> {
    const model = (config.model || config.audioModel).trim();
	const translation = await findParameterTranslation({...config,model});
	if (!translation || !translation.accountProxy) {
    if (!translation) assertAudioConfig(config, model);

    const directProvider = !translation && !usesAccountProxy(config) ? (isAutoDLConfig(config, model) ? "autodl" : isUCloudAudioConfig(config, model) ? "ucloud" : null) : null;
    if (directProvider) {
        const body = await buildAudioSpeechRequest(config, model, prompt, referenceAudio);
        const result = await (await import("./direct-ai")).requestDirectAudioURL({ ...config, model, audioModel: model }, directProvider, body, options.signal);
        return syncGeneratedAudio({ id: options.clientTaskId || result.id, status: "completed", progress: 100, url: result.url, audio_url: result.url, mimeType: "audio/wav" }, result.id);
    }
    if (!usesAccountProxy(config) || isGeminiTtsModel(model) && isGeminiConfig(config, model)) {
        const blob = await requestAudioGeneration(config, prompt, referenceAudio, options.signal);
        options.signal?.throwIfAborted();
        const format = audioResponseFormat(config, model);
        const stored = await storeGeneratedAudio(blob, format);
        const now = new Date().toISOString();
        return {
            id: options.clientTaskId || `local_audio_task_${nanoid()}`,
            status: "completed",
            progress: 100,
            url: stored.url,
            audio_url: stored.url,
            storageKey: stored.storageKey,
            mimeType: stored.mimeType,
            bytes: stored.bytes,
            started_at: now,
            startedAt: now,
            created_at: now,
            createdAt: now,
            completed_at: now,
        };
    }

	}
    const request: RequestInit = {
        method: "POST",
        headers: translation ? translationHeaders(config,translation) : aiHeaders(config),
        body: JSON.stringify({
            endpoint: "/audio/speech",
            nodeId: options.nodeId || "",
            sourceId: options.sourceId || "",
            clientTaskId: options.clientTaskId || "",
            prompt,
            request: translation ? translationBody({...config,model},await audioTranslationInput(config,model,prompt,referenceAudio)) : await buildAudioSpeechRequest(config, model, prompt, referenceAudio),
        }),
    };
    options.signal?.throwIfAborted();
    options.onServerTask?.();
    const response = await fetch("/api/v1/canvas/audio-tasks", request);
    if (!response.ok) throw new Error(await readFetchError(response, "音频任务创建失败"));
    const payload = (await response.json()) as { code?: number; msg?: string; data?: CanvasAudioTask };
    if (payload.code !== 0 || !payload.data) throw new Error(payload.msg || "音频任务创建失败");
    refreshRemoteUser(config);
    return syncGeneratedAudio(payload.data);
}

async function audioTranslationInput(config: AiConfig, model: string, prompt: string, referenceAudio?: ReferenceAudio): Promise<TranslationInput> {
    const miniMax = isMiniMaxTtsConfig(config, model);
    const voice =
        isGeminiTtsModel(model) && isGeminiConfig(config, model)
            ? config.geminiTtsVoice
            : isGlmTtsModel(model)
              ? config.glmTtsVoice
              : miniMax
                ? config.miniMaxTtsVoice
                : isMimoTtsModel(model)
                  ? config.mimoTtsVoice
                  : isGrok2APITtsConfig(config, model)
                    ? config.grokTtsVoice
                    : config.audioVoice;
    const speed = isGlmTtsModel(model) ? config.glmTtsSpeed : miniMax ? config.miniMaxTtsSpeed : isGrok2APITtsConfig(config, model) ? config.grokTtsSpeed : config.audioSpeed;
    return {
        kind: "audio",
        variables: {
            model,
            prompt,
            voice,
            audioFormat: audioResponseFormat(config, model),
            speed: Number(speed),
            instructions: config.audioInstructions,
            audios: referenceAudio ? [await translationMediaAddress(await resolveMediaUrl(referenceAudio.storageKey, referenceAudio.url))] : [],
        },
    };
}

export async function pollCanvasAudioTaskStatus(taskId: string, signal?: AbortSignal): Promise<CanvasAudioTask> {
    const token = useUserStore.getState().token;
    if (!token) throw new Error("请先登录后再使用云端渠道");
    const response = await fetch(`/api/v1/canvas/audio-tasks/${encodeURIComponent(taskId)}`, {
        signal,
        headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) throw new Error(await readFetchError(response, "读取音频任务失败"));
    const payload = (await response.json()) as { code?: number; msg?: string; data?: CanvasAudioTask };
    if (payload.code !== 0 || !payload.data) throw new Error(payload.msg || "读取音频任务失败");
    return syncGeneratedAudio(payload.data);
}

async function syncGeneratedAudio(task: CanvasAudioTask, resultId = task.started_at): Promise<CanvasAudioTask> {
    const url = task.audio_url || task.url || "";
    if (task.status !== "completed" || !url || task.storageKey) return task;
    const key = `audio:${task.id}:${resultId}`;
    const media = /^data:/i.test(url)
        ? await uploadMediaFile(url, "audio", key).catch(() => null)
        : await autoSyncToCloud(key, () => uploadRemoteMediaToServer(url, "media"));
    return media ? { ...task, url: media.url, audio_url: media.url, storageKey: media.storageKey, bytes: media.bytes, mimeType: media.mimeType } : task;
}

async function buildAudioSpeechRequest(config: AiConfig, model: string, prompt: string, referenceAudio?: ReferenceAudio) {
    if (isAutoDLConfig(config, model)) {
        if (!referenceAudio) throw new Error("请连接并选择参考音频节点");
        const { autoDLReferenceURL } = await import("./direct-ai");
        return { model, input: prompt, reference_audio: await autoDLReferenceURL(referenceAudio) };
    }
    if (isUCloudAudioConfig(config, model)) {
        return createUCloudAudioBody({ ...config, model, audioModel: model }, model, prompt, referenceAudio);
    }
    if (isGeminiTtsModel(model) && isGeminiConfig(config, model)) {
        if (referenceAudio) throw new Error("Gemini TTS 不支持参考音频");
        return { model, ...buildGeminiTtsRequest(config, prompt) };
    }
    if (isMiniMaxTtsConfig(config, model)) {
        if (referenceAudio) throw new Error("MiniMax TTS 不支持参考音频");
        return {
            model,
            input: prompt,
            voice: normalizeMiniMaxTtsVoice(config.miniMaxTtsVoice),
            response_format: normalizeMiniMaxTtsFormat(config.miniMaxTtsFormat),
            speed: Number(normalizeMiniMaxTtsSpeed(config.miniMaxTtsSpeed)),
        };
    }
    if (isGlmTtsModel(model)) {
        if (prompt.length > 1024) throw new Error("GLM-TTS 文本不能超过 1024 个字符");
        return {
            model,
            input: prompt,
            voice: normalizeGlmTtsVoice(config.glmTtsVoice),
            response_format: normalizeGlmTtsFormat(config.glmTtsFormat),
            speed: Number(normalizeGlmTtsSpeed(config.glmTtsSpeed)),
        };
    }
    if (isMimoTtsModel(model)) {
        const instructions = config.audioInstructions.trim();
        return {
            model,
            input: prompt,
            ...(isMimoPresetTtsModel(model) ? { voice: normalizeMimoTtsVoice(config.mimoTtsVoice) } : {}),
            ...(isMimoVoiceDesignModel(model) ? { mimo_voice_design_prompt: config.mimoVoiceDesignPrompt.trim() } : {}),
            ...(isMimoVoiceCloneModel(model) ? { mimo_voice_clone_audio: await referenceAudioDataUrl(referenceAudio) } : {}),
            ...((isMimoPresetTtsModel(model) || isMimoVoiceCloneModel(model)) && instructions ? { instructions } : {}),
            response_format: normalizeMimoTtsFormat(config.mimoTtsFormat),
        };
    }
    if (isGrok2APITtsConfig(config, model)) {
        return {
            model,
            input: prompt,
            voice_id: config.grokTtsVoice || "eve",
            language: normalizeGrokTtsLanguage(config.grokTtsLanguage),
            output_format: { codec: normalizeGrokTtsFormat(config.grokTtsFormat) },
            speed: Number(normalizeGrokTtsSpeed(config.grokTtsSpeed)),
        };
    }

    const instructions = config.audioInstructions.trim();
    return {
        model,
        input: prompt,
        voice: normalizeAudioVoiceValue(config.audioVoice),
        response_format: normalizeAudioFormatValue(config.audioFormat),
        speed: Number(normalizeAudioSpeedValue(config.audioSpeed)),
        ...(instructions ? { instructions } : {}),
    };
}

function audioResponseFormat(config: AiConfig, model: string) {
    if (isUCloudAudioConfig(config, model)) return "wav";
    if (isGeminiTtsModel(model) && isGeminiConfig(config, model)) return "wav";
    if (isMiniMaxTtsConfig(config, model)) return normalizeMiniMaxTtsFormat(config.miniMaxTtsFormat);
    if (isGlmTtsModel(model)) return normalizeGlmTtsFormat(config.glmTtsFormat);
    if (isMimoTtsModel(model)) return normalizeMimoTtsFormat(config.mimoTtsFormat);
    if (isGrok2APITtsConfig(config, model)) return normalizeGrokTtsFormat(config.grokTtsFormat);
    return normalizeAudioFormatValue(config.audioFormat);
}

function buildGeminiTtsRequest(config: AiConfig, prompt: string) {
    return {
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: normalizeGeminiTtsVoice(config.geminiTtsVoice) } } },
        },
    };
}

function decodeGeminiAudio(payload: GeminiAudioResponse) {
    const inlineData = payload.candidates?.flatMap((candidate) => candidate.content?.parts || []).find((part) => Boolean(part.inlineData?.data))?.inlineData;
    if (!inlineData?.data) throw new Error(geminiErrorMessage(payload, "Gemini TTS 没有返回音频数据"));
    return geminiPcmBase64ToWav(inlineData.data);
}

function decodeMiniMaxAudio(payload: MiniMaxAudioResponse, format: string) {
    if (payload.base_resp?.status_code) throw new Error(payload.base_resp.status_msg || "MiniMax TTS 生成失败");
    const audio = payload.data?.audio?.trim() || "";
    if (!audio || audio.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(audio)) throw new Error("MiniMax TTS 没有返回有效音频");
    const bytes = new Uint8Array(audio.length / 2);
    for (let index = 0; index < bytes.length; index += 1) {
        bytes[index] = Number.parseInt(audio.slice(index * 2, index * 2 + 2), 16);
    }
    return new Blob([bytes], { type: audioMimeType(format) });
}

async function buildMiMoNativeRequest(config: AiConfig, model: string, prompt: string, referenceAudio?: ReferenceAudio) {
    const messages: Array<{ role: "user" | "assistant"; content: string }> = [];
    const instructions = config.audioInstructions.trim();
    if (isMimoVoiceDesignModel(model)) {
        const description = config.mimoVoiceDesignPrompt.trim();
        if (!description) throw new Error("请填写音色描述");
        messages.push({ role: "user", content: description });
    } else if (instructions && (isMimoPresetTtsModel(model) || isMimoVoiceCloneModel(model))) {
        messages.push({ role: "user", content: instructions });
    }
    messages.push({ role: "assistant", content: prompt });

    return {
        model,
        messages,
        audio: {
            format: normalizeMimoTtsFormat(config.mimoTtsFormat),
            ...(isMimoPresetTtsModel(model) ? { voice: normalizeMimoTtsVoice(config.mimoTtsVoice) } : {}),
            ...(isMimoVoiceCloneModel(model) ? { voice: await referenceAudioDataUrl(referenceAudio) } : {}),
        },
    };
}

async function referenceAudioDataUrl(referenceAudio?: ReferenceAudio) {
    if (!referenceAudio) throw new Error("请连接并选择参考音频节点");
    const url = await resolveMediaUrl(referenceAudio.storageKey, referenceAudio.url);
    if (!url) throw new Error("参考音频不可用");
    const response = await fetch(url);
    if (!response.ok) throw new Error(`读取参考音频失败（${response.status}）`);
    const blob = await response.blob();
    const mimeType = normalizeCloneMimeType(blob.type) || normalizeCloneMimeType(referenceAudio.type);
    if (!mimeType) throw new Error("参考音频仅支持 MP3 或 WAV");
    const base64 = await blobToBase64(blob);
    if (base64.length > 10 * 1024 * 1024) throw new Error("参考音频 Base64 编码后不能超过 10MB");
    return `data:${mimeType};base64,${base64}`;
}

function normalizeCloneMimeType(value: string) {
    const type = value.trim().toLowerCase().split(";")[0];
    if (type === "audio/mpeg" || type === "audio/mp3") return "audio/mpeg";
    if (type === "audio/wav" || type === "audio/x-wav" || type === "audio/wave") return "audio/wav";
    return "";
}

function blobToBase64(blob: Blob) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error("读取参考音频失败"));
        reader.onload = () => {
            const value = typeof reader.result === "string" ? reader.result : "";
            const separator = value.indexOf(",");
            resolve(separator >= 0 ? value.slice(separator + 1) : value);
        };
        reader.readAsDataURL(blob);
    });
}

function decodeMiMoAudio(payload: MiMoAudioResponse, format: string) {
    const data = payload.choices?.[0]?.message?.audio?.data?.trim() || "";
    if (!data) throw new Error("MiMo 没有返回音频数据");
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return new Blob([bytes], { type: audioMimeType(format) });
}

function assertAudioConfig(config: AiConfig, model: string) {
    if (!model) throw new Error("请先配置音频模型");
    if (config.channelMode !== "local") return;
    if (!isMimoTtsModel(model) && !isGeminiConfig(config, model) && !isAutoDLConfig(config, model) && !isUCloudAudioConfig(config, model)) {
        if (!config.baseUrl.trim()) throw new Error("请先配置 Base URL");
        if (!config.apiKey.trim()) throw new Error("请先配置 API Key");
        return;
    }
    const channel = localChannelForActiveModel({ ...config, model, audioModel: model });
    if (!(channel?.baseUrl || config.baseUrl).trim()) throw new Error("请先配置 Base URL");
    if (!(channel?.apiKey || config.apiKey).trim()) throw new Error("请先配置 API Key");
}

async function assertAudioBlob(blob: Blob) {
    if (!blob.type.includes("json")) return;
    let payload: { code?: number; msg?: string; error?: { message?: string } };
    try {
        payload = JSON.parse(await blob.text()) as { code?: number; msg?: string; error?: { message?: string } };
    } catch {
        return;
    }
    if (typeof payload.code === "number" && payload.code !== 0) throw new Error(payload.msg || "音频生成失败");
    if (payload.error?.message) throw new Error(payload.error.message);
}

function readAxiosError(error: unknown, fallback: string) {
    if (axios.isAxiosError<{ error?: { message?: string }; msg?: string; code?: number }>(error)) {
        const responseData = error.response?.data;
        return responseData?.msg || responseData?.error?.message || statusMessage(error.response?.status, fallback);
    }
    return error instanceof Error ? error.message : fallback;
}

async function readFetchError(response: Response, fallback: string) {
    try {
        const payload = (await response.json()) as { msg?: string; error?: { message?: string } };
        return payload.msg || payload.error?.message || statusMessage(response.status, fallback);
    } catch {
        return statusMessage(response.status, fallback);
    }
}

function statusMessage(status: number | undefined, fallback: string) {
    if (status === 401 || status === 403) return "鉴权失败，请检查 API Key、套餐权限或模型权限";
    if (status === 429) return "请求被限流或额度不足，请稍后重试";
    return status ? `${fallback}（${status}）` : fallback;
}
