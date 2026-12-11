"use client";

import { App, Button, Form, Input, Modal, Radio, Segmented, Select, Switch } from "antd";
import { BookOpen, Check, Database, ExternalLink, HardDrive, LayoutGrid, Plus, RefreshCw, SlidersHorizontal, Sparkles, Trash2, Volume2 } from "lucide-react";
import dynamic from "next/dynamic";
import { useEffect, useRef, useState } from "react";

import { ChannelModelSelectorModal } from "@/components/channel-model-selector-modal";
import type { WorkflowChannelSettings } from "@/components/workflow/workflow-channel-pane";
import { GrokTtsVoiceSelect } from "@/components/grok-tts-voice-select";
import { MiniMaxTtsVoiceSelect } from "@/components/minimax-tts-voice-select";
import { UCloudTtsVoiceSelect } from "@/components/audio-settings-panel";
import { ModelPicker } from "@/components/model-picker";
import { PromptSourcesConfigPane } from "@/components/layout/prompt-sources-config-pane";
import { fetchImageModels } from "@/services/api/image";
import { isUCloudAudioConfig, normalizeUCloudTtsLanguage, ucloudTtsLanguageOptions } from "@/services/api/ucloud";
import { fetchUserConfig, measureUserStorageProvider, syncUserModelConfig, syncUserStorageProvider } from "@/services/api/user-config";
import { clearStorageConfigCache as clearFileStorageCache } from "@/services/file-storage";
import { clearStorageConfigCache as clearImageStorageCache, defaultUserStorageProvider, defaultUserWebDAVStorageProvider, loadStorageConfig, loadUserS3StorageProvider, loadUserWebDAVStorageProvider, saveUserStorageProvider, saveUserWebDAVStorageProvider, type UserStorageProvider } from "@/services/image-storage";
import { audioFormatOptions, audioVoiceOptions, glmTtsFormatOptions, glmTtsVoiceOptions, isGlmTtsModel, normalizeAudioSpeedValue, normalizeGlmTtsFormat, normalizeGlmTtsSpeed, normalizeGlmTtsVoice } from "@/lib/audio-generation";
import { grokTtsFormatOptions, grokTtsLanguageOptions, isGrok2APITtsConfig, normalizeGrokTtsFormat, normalizeGrokTtsLanguage, normalizeGrokTtsSpeed } from "@/lib/grok-tts";
import { isGeminiConfig, isGeminiTtsModel } from "@/lib/gemini";
import { geminiTtsVoiceOptions, normalizeGeminiTtsVoice } from "@/lib/gemini-tts";
import { isMiniMaxTtsConfig, miniMaxTtsFormatOptions, normalizeMiniMaxTtsFormat, normalizeMiniMaxTtsSpeed, normalizeMiniMaxTtsVoice } from "@/lib/minimax-tts";
import { miniMaxTtsVoiceOptions } from "@/lib/minimax-tts-voices";
import { isMimoPresetTtsModel, isMimoTtsModel, isMimoVoiceCloneModel, isMimoVoiceDesignModel, mimoTtsFormatOptions, mimoTtsVoiceOptions } from "@/lib/mimo-tts";
import { isWorkflowProtocol, modelChannelApiKeyUrls, modelChannelDefaultBaseUrls, modelChannelProtocolOptions, type ModelChannelProtocol } from "@/lib/model-channel";
import { startTokenDanceOAuth } from "@/lib/tokendance-oauth";
import type { WorkflowChannelData, WorkflowEntry } from "@/lib/workflow-channel";
import { listWorkflowChannels, readWorkflowChannel, replaceWorkflowChannels, saveWorkflowChannel } from "@/services/workflow-channel-storage";
import { channelProtocolForConfig, filterChannelModelsByCapability, normalizeLocalChannels, useConfigStore, useEffectiveConfig, type AiConfig, type LocalModelChannel, type ModelCapabilities, type ModelCapability } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import { useChannelTranslationStore } from "@/stores/use-channel-translation-store";

type ModelGroup = {
    capability: ModelCapability;
    modelKey: "imageModel" | "videoModel" | "textModel" | "audioModel";
    workflowKey?: "imageWorkflowRef" | "videoWorkflowRef" | "audioWorkflowRef";
    channelKey: "imageChannelId" | "videoChannelId" | "textChannelId" | "audioChannelId";
    modelsKey: "imageModels" | "videoModels" | "textModels" | "audioModels";
    defaultLabel: string;
    optionsLabel: string;
};

const modelGroups: ModelGroup[] = [
    { capability: "image", modelKey: "imageModel", workflowKey: "imageWorkflowRef", channelKey: "imageChannelId", modelsKey: "imageModels", defaultLabel: "默认生图模型", optionsLabel: "生图模型可选项" },
    { capability: "video", modelKey: "videoModel", workflowKey: "videoWorkflowRef", channelKey: "videoChannelId", modelsKey: "videoModels", defaultLabel: "默认视频模型", optionsLabel: "视频模型可选项" },
    { capability: "text", modelKey: "textModel", channelKey: "textChannelId", modelsKey: "textModels", defaultLabel: "默认文本模型", optionsLabel: "文本模型可选项" },
    { capability: "audio", modelKey: "audioModel", workflowKey: "audioWorkflowRef", channelKey: "audioChannelId", modelsKey: "audioModels", defaultLabel: "默认音频模型", optionsLabel: "音频模型可选项" },
];

type ConfigSectionKey = "channels" | "models" | "audio" | "canvas" | "prompts" | "s3" | "webdav";
type ProtocolFilterKey = "all" | "recommended" | "general" | "workflow";
type PresetChannelCard = {
    id: string;
    name: string;
    protocol: ModelChannelProtocol;
    baseUrl: string;
    apiKeyUrl?: string;
    icon?: string;
    invertInDark?: boolean;
    description?: string;
    category: Exclude<ProtocolFilterKey, "all">;
};

const presetChannelCards: PresetChannelCard[] = [
    { id: "openai", name: "OpenAI", protocol: "openai", baseUrl: "https://api.openai.com", icon: "/icons/openai.svg", invertInDark: true, category: "general" },
    { id: "gemini", name: "Gemini", protocol: "gemini", baseUrl: "https://generativelanguage.googleapis.com", icon: "/icons/gemini.svg", category: "general" },
    { id: "grok2api", name: "Grok2API", protocol: "grok2api", baseUrl: "", icon: "/icons/grok.svg", invertInDark: true, category: "general" },
    { id: "minimax", name: "MiniMax", protocol: "minimax", baseUrl: "https://api.minimax.cn", apiKeyUrl: "https://platform.minimaxi.com/user-center/basic-information/interface-key", icon: "/icons/minimax.svg", category: "recommended" },
    { id: "ark", name: "火山方舟", protocol: "ark", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", icon: "/icons/doubao.svg", category: "recommended" },
    { id: "mimo", name: "MiMo", protocol: "mimo", baseUrl: "https://api.xiaomimimo.com", apiKeyUrl: "https://platform.xiaomimimo.com/?ref=JFZQR2", icon: "/icons/xiaomi.svg", invertInDark: true, category: "recommended" },
    { id: "88api", name: "88API", protocol: "88api", baseUrl: "https://88api.net", apiKeyUrl: "https://88api.net/sign-up?aff=25ty", icon: "https://gcore.jsdelivr.net/gh/tigerowo/infinite-canvas@v0.8.5/assets/88.webp", category: "recommended" },
    { id: "ucloud", name: "UCloud", protocol: "ucloud", baseUrl: "https://cp.compshare.cn", apiKeyUrl: "https://www.compshare.cn/video-studio?ytag=GPU_YY_YX_git-tigerowo/infinite-canvas", icon: "https://raw.githubusercontent.com/tigerowo/infinite-canvas/main/assets/compshare.svg", description: "H3 图视频，768P 仅 0.08 元/秒", category: "recommended" },
    { id: "metaso", name: "METASO", protocol: "minimax", baseUrl: "https://metaso.cn/api/minimax", apiKeyUrl: "https://metaso.cn/minimax-h3/?s=tt", icon: "https://gcore.jsdelivr.net/gh/tigerowo/infinite-canvas@v0.8.5/assets/metaso.png", description: "H3 图视频，768P 仅 0.09 元/秒", category: "recommended" },
    { id: "tokendance", name: "TokenDance", protocol: "tokendance", baseUrl: "https://tokendance.space/gateway", icon: "https://tokendance.space/TokenDance%E5%93%81%E7%89%8C%E5%9B%BE%E6%A0%87-%E9%BB%91%E8%89%B2%E5%BA%95.svg", description: "稳定支持主流文图音视频模型，SD 2 mini 低至 0.09 元/秒", category: "recommended" },
    { id: "infistar", name: "无限星河", protocol: "openai", baseUrl: "https://infistar.cc", apiKeyUrl: "https://www.infistar.cc/register?aff=U7BN42KW&ref_source=link",  icon: "https://infistar.cc/header-logo.svg", description: "品牌模型低至官方价 0.1 折", category: "recommended" },
    { id: "apimart", name: "APIMart", protocol: "apimart", baseUrl: "https://api.apimart.ai", apiKeyUrl: "https://apimart.ai/register?aff=fWMrEv", category: "recommended" },
    { id: "autodl", name: "AutoDL", protocol: "autodl", baseUrl: "https://autodl.art", category: "recommended" },
    { id: "runninghub", name: "RunningHub", protocol: "runninghub", baseUrl: "https://www.runninghub.cn", category: "workflow" },
    { id: "comfyui", name: "ComfyUI", protocol: "comfyui", baseUrl: "", category: "workflow" },
    { id: "kie", name: "KIE", protocol: "kie", baseUrl: "https://api.kie.ai/api", category: "recommended" },
];

const protocolFilterOptions: Array<{ key: ProtocolFilterKey; label: string }> = [
    { key: "all", label: "全部" },
    { key: "recommended", label: "快捷接入" },
    { key: "general", label: "通用协议" },
    { key: "workflow", label: "工作流" },
];

const WorkflowChannelPane = dynamic(() => import("@/components/workflow/workflow-channel-pane").then((module) => module.WorkflowChannelPane), { ssr: false });

export function AppConfigModal() {
    const { message } = App.useApp();
    const [selectedSection, setSelectedSection] = useState<ConfigSectionKey>("channels");
    const [activeChannelId, setActiveChannelId] = useState("");
    const [protocolFilter, setProtocolFilter] = useState<ProtocolFilterKey>("all");
    const [loadingModels, setLoadingModels] = useState(false);
    const [savingConfig, setSavingConfig] = useState(false);
    const [modelSelectChannelId, setModelSelectChannelId] = useState("");
    const [parameterTranslation, setParameterTranslation] = useState<string>();
    const [workflowEntries, setWorkflowEntries] = useState<WorkflowEntry[]>([]);
    const accountConfigRef = useRef<{ ready: boolean; workflowChannels?: WorkflowChannelData[] }>({ ready: false });
    const [remoteStorageSyncEnabled, setRemoteStorageSyncEnabled] = useState(false);
    const [remoteWebDAVStorageSyncEnabled, setRemoteWebDAVStorageSyncEnabled] = useState(false);
    const [allowUserStorageProvider, setAllowUserStorageProvider] = useState(false);
    const [userStorage, setUserStorage] = useState(() => defaultUserStorageProvider());
    const [userWebDAVStorage, setUserWebDAVStorage] = useState(() => defaultUserWebDAVStorageProvider());
    const [measuringStorageType, setMeasuringStorageType] = useState<"s3" | "webdav" | null>(null);
    const [storageUsageText, setStorageUsageText] = useState("");
    const [webDAVStorageUsageText, setWebDAVStorageUsageText] = useState("");
    const config = useConfigStore((state) => state.config);
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const isConfigOpen = useConfigStore((state) => state.isConfigOpen);
    const shouldPromptContinue = useConfigStore((state) => state.shouldPromptContinue);
    const setConfigDialogOpen = useConfigStore((state) => state.setConfigDialogOpen);
    const clearPromptContinue = useConfigStore((state) => state.clearPromptContinue);
    const publicSettings = useConfigStore((state) => state.publicSettings);
    const token = useUserStore((state) => state.token);
    const user = useUserStore((state) => state.user);
    const effectiveConfig = useEffectiveConfig();
    const modelChannel = publicSettings?.modelChannel;
    const isLoggedIn = Boolean(token && user);
    const canUseRemoteChannel = isLoggedIn && (user?.role === "admin" || modelChannel?.allowUserRemoteChannel === true);
    const allowCustomChannel = isLoggedIn && modelChannel?.allowCustomChannel === true;
    const effectiveMode = canUseRemoteChannel ? (allowCustomChannel ? config.channelMode : "remote") : "local";
    const localModelConfig: AiConfig = effectiveMode === "local" && config.channelMode !== "local" ? { ...config, channelMode: "local" } : config;
    const modelConfig = effectiveMode === "remote" ? effectiveConfig : localModelConfig;
    const canUseUserStorageProvider = allowUserStorageProvider;
    const glmTts = isGlmTtsModel(config.audioModel);
    const audioConfig = { ...modelConfig, model: config.audioModel, audioModel: config.audioModel, activeChannelId: modelConfig.audioChannelId || modelConfig.activeChannelId };
    const grokTts = isGrok2APITtsConfig(audioConfig, config.audioModel);
    const geminiTts = isGeminiTtsModel(config.audioModel) && isGeminiConfig(audioConfig, config.audioModel);
    const miniMaxTts = isMiniMaxTtsConfig(audioConfig, config.audioModel);
    const officialMiniMaxTts = miniMaxTts && channelProtocolForConfig(audioConfig) === "minimax";
    const ucloudTts = isUCloudAudioConfig(audioConfig, config.audioModel);
    const localChannels = normalizeLocalChannels(config);
    const activeChannel = localChannels.find((channel) => channel.id === activeChannelId) || localChannels[0];
    const modelSelectChannel = localChannels.find((channel) => channel.id === modelSelectChannelId);
    const visibleSections = [
        ...(effectiveMode === "local" ? [{ key: "channels" as const, label: "模型渠道", icon: SlidersHorizontal, activeDot: false }] : []),
        { key: "models" as const, label: "默认模型", icon: Sparkles, activeDot: false },
        { key: "audio" as const, label: "音频设置", icon: Volume2, activeDot: false },
        { key: "canvas" as const, label: "画布与生成", icon: LayoutGrid, activeDot: false },
        ...(effectiveMode === "local" ? [{ key: "prompts" as const, label: "提示词源", icon: BookOpen, activeDot: false }] : []),
        ...(canUseUserStorageProvider ? [
            { key: "s3" as const, label: "S3 / R2", icon: Database, activeDot: userStorage.enabled },
            { key: "webdav" as const, label: "WebDAV", icon: HardDrive, activeDot: userWebDAVStorage.enabled },
        ] : []),
    ];
    const activeSection = visibleSections.some((section) => section.key === selectedSection) ? selectedSection : visibleSections[0].key;
    const filteredPresets = protocolFilter === "all" ? presetChannelCards : presetChannelCards.filter((preset) => preset.category === protocolFilter);
    const activeBaseUrl = activeChannel?.baseUrl.trim().replace(/\/+$/, "") || "";
    const activeApiKeyUrl = presetChannelCards.find((preset) => preset.protocol === activeChannel?.protocol && preset.baseUrl && preset.baseUrl === activeBaseUrl)?.apiKeyUrl || (activeChannel ? modelChannelApiKeyUrls[activeChannel.protocol] : undefined);

    useEffect(() => {
        setParameterTranslation(undefined);
        if (!modelSelectChannelId) return;
        let canceled = false;
        void useChannelTranslationStore.getState().load(user?.id || "guest")
            .then((records) => { if (!canceled) setParameterTranslation(records[modelSelectChannelId] || ""); })
            .catch((error) => { if (!canceled) message.error(error instanceof Error ? error.message : "读取传参配置失败"); });
        return () => { canceled = true; };
    }, [modelSelectChannelId, user?.id, message]);

    useEffect(() => {
        setWorkflowEntries([]);
        if (!modelSelectChannel || !isWorkflowProtocol(modelSelectChannel.protocol)) return;
        const protocol = modelSelectChannel.protocol;
        let canceled = false;
		void readWorkflowChannel(user?.id || "guest", protocol, modelSelectChannel.id)
            .then((items) => { if (!canceled) setWorkflowEntries(items); })
            .catch((error) => { if (!canceled) message.error(error instanceof Error ? error.message : "读取工作流配置失败"); });
        return () => { canceled = true; };
    }, [modelSelectChannelId, modelSelectChannel?.protocol, user?.id]);

    useEffect(() => {
        setUserStorage(loadUserS3StorageProvider() || defaultUserStorageProvider());
        setUserWebDAVStorage(loadUserWebDAVStorageProvider() || defaultUserWebDAVStorageProvider());
        accountConfigRef.current = { ready: false };
        if (!isConfigOpen || !token || !user?.id) return;
        const accountToken = token;
        const accountId = user.id;
        const translationRevision = useChannelTranslationStore.getState().revisions[accountId] || 0;
        let canceled = false;
        void fetchUserConfig(accountToken)
            .then(async (payload) => {
                if (canceled || useUserStore.getState().token !== accountToken || useUserStore.getState().user?.id !== accountId) return;
                const remoteConfig = payload.modelConfig;
                const remoteWorkflowChannels = remoteConfig?.workflowChannels;
                const syncS3 = remoteConfig?.syncStorageConfig === true;
                const syncWebDAV = remoteConfig?.syncWebDAVStorageConfig === true;
                setRemoteStorageSyncEnabled(syncS3);
                setRemoteWebDAVStorageSyncEnabled(syncWebDAV);
                if (remoteConfig) {
                    const { workflowChannels, channelTranslations, ...modelFields } = remoteConfig;
                    delete modelFields.workflowSyncTouched;
                    await useChannelTranslationStore.getState().replace(accountId, channelTranslations || [], translationRevision);
                    if (canceled || useUserStore.getState().token !== accountToken || useUserStore.getState().user?.id !== accountId) return;
                    if (workflowChannels !== undefined) {
                        try {
                            await replaceWorkflowChannels(accountId, workflowChannels);
                            if (canceled || useUserStore.getState().token !== accountToken || useUserStore.getState().user?.id !== accountId) return;
                            updateConfig("workflowSyncTouched", true);
                        } catch {
                            if (canceled || useUserStore.getState().token !== accountToken || useUserStore.getState().user?.id !== accountId) return;
                            updateConfig("workflowSyncTouched", false);
                        }
                    }
                    if (canceled || useUserStore.getState().token !== accountToken || useUserStore.getState().user?.id !== accountId) return;
                    Object.entries(modelFields)
                        .forEach(([key, value]) => updateConfig(key as keyof AiConfig, value as never));
                }
                accountConfigRef.current = { ready: true, workflowChannels: remoteWorkflowChannels };
                updateConfig("syncStorageConfig", syncS3);
                updateConfig("syncWebDAVStorageConfig", syncWebDAV);
                if (syncS3 && payload.storageProvider?.s3) {
                    const next = { ...defaultUserStorageProvider(), ...payload.storageProvider.s3, type: "s3" as const };
                    setUserStorage(next);
                    saveUserStorageProvider(next);
                }
                if (syncWebDAV && payload.storageProvider?.webdav) {
                    const next = { ...defaultUserWebDAVStorageProvider(), ...payload.storageProvider.webdav, type: "webdav" as const };
                    setUserWebDAVStorage(next);
                    saveUserWebDAVStorageProvider(next);
                }
            })
            .catch(() => { });
        return () => {
            canceled = true;
        };
    }, [isConfigOpen, token, updateConfig, user?.id]);

    useEffect(() => {
        if (!isConfigOpen) return;
        let canceled = false;
        void loadStorageConfig()
            .then((storage) => {
                if (!canceled) setAllowUserStorageProvider(storage.allowUserProvider === true);
            })
            .catch(() => {
                if (!canceled) setAllowUserStorageProvider(false);
            });
        return () => {
            canceled = true;
        };
    }, [isConfigOpen]);

    const finishConfig = async () => {
        const localIncomplete = effectiveMode === "local" && normalizeLocalChannels(config).filter((channel) => !isWorkflowProtocol(channel.protocol)).some((channel) => !channel.baseUrl.trim() || !channel.apiKey.trim());
        const modelIncomplete = !modelConfig.imageModel.trim() || !modelConfig.videoModel.trim() || !modelConfig.textModel.trim();
		if (userStorage.enabled && userWebDAVStorage.enabled) {
			message.error("S3/R2 与 WebDAV 不能同时启用");
			return;
		}
		if (token && !accountConfigRef.current.ready) {
			message.warning("账号配置仍在加载，请稍后再保存");
			return;
		}
        if (!canUseRemoteChannel && config.channelMode !== "local") updateConfig("channelMode", "local");
        else if (canUseRemoteChannel && !allowCustomChannel && config.channelMode !== "remote") updateConfig("channelMode", "remote");
        if (canUseUserStorageProvider) {
            saveUserStorageProvider(userStorage);
            saveUserWebDAVStorageProvider(userWebDAVStorage);
        }
        setSavingConfig(true);
		try {
			if (token) {
                const configToSave = effectiveMode === "local" && config.channelMode !== "local" ? { ...config, channelMode: "local" as const } : config;
                const workflowChannels = normalizeLocalChannels(config).filter((channel) => isWorkflowProtocol(channel.protocol));
                let workflowData = accountConfigRef.current.workflowChannels;
                if (config.workflowSyncTouched) {
                    const stored = user?.id ? await listWorkflowChannels(user.id) : [];
                    const activeKeys = new Set(workflowChannels.map((channel) => `${channel.protocol}:${channel.id}`));
                    workflowData = stored.filter((channel) => activeKeys.has(`${channel.protocol}:${channel.channelId}`));
                }
                const translations = user?.id && accountConfigRef.current.ready
                    ? await useChannelTranslationStore.getState().list(user.id, normalizeLocalChannels(configToSave).map((channel) => channel.id)) : undefined;
                await syncUserModelConfig(token, configToSave, workflowData, translations);
            }
            const providers = {
                ...(config.syncStorageConfig || remoteStorageSyncEnabled ? { s3: config.syncStorageConfig ? userStorage : { ...userStorage, enabled: false, endpoint: "", bucket: "", accessKeyId: "", secretAccessKey: "" } } : {}),
                ...(config.syncWebDAVStorageConfig || remoteWebDAVStorageSyncEnabled ? { webdav: config.syncWebDAVStorageConfig ? userWebDAVStorage : { ...userWebDAVStorage, enabled: false, endpoint: "", username: "", password: "" } } : {}),
            };
            if (token && canUseUserStorageProvider && Object.keys(providers).length) {
                await syncUserStorageProvider(token, providers);
                setRemoteStorageSyncEnabled(config.syncStorageConfig);
                setRemoteWebDAVStorageSyncEnabled(config.syncWebDAVStorageConfig);
            }
            clearImageStorageCache();
            clearFileStorageCache();
            setConfigDialogOpen(false);
            if ((config.syncStorageConfig || config.syncWebDAVStorageConfig) && !token) message.warning("请登录后再同步配置");
            else if (localIncomplete || modelIncomplete) message.warning("部分模型或本地渠道密钥尚未配置完整，配置已保存");
            else message.success(shouldPromptContinue ? "配置已保存，请继续刚才的请求" : "配置已保存");
            clearPromptContinue();
        } catch (error) {
            message.error(error instanceof Error ? "同步配置失败：" + error.message : "同步配置失败");
        } finally {
            setSavingConfig(false);
        }
    };

    const refreshModels = async () => {
        if (effectiveMode === "remote") return;
        const allChannels = normalizeLocalChannels(config);
        const channels = allChannels.filter((channel) => !isWorkflowProtocol(channel.protocol));
        if (channels.some((channel) => !channel.baseUrl.trim() || !channel.apiKey.trim())) {
            message.error("请先填写所有本地渠道的 Base URL 和 API Key");
            return;
        }
        setLoadingModels(true);
        try {
            const results = await Promise.allSettled(channels.map(async (channel) => fetchImageModels(configForLocalChannel(config, channel))));
            const updated = new Map(channels.map((channel, index) => [channel.id, results[index]] as const));
            updateLocalChannels(allChannels.map((channel) => {
                const result = updated.get(channel.id);
                return result?.status === "fulfilled" ? { ...channel, models: result.value } : channel;
            }));
            const failedCount = results.filter((result) => result.status === "rejected").length;
            if (failedCount) message.warning(`${failedCount} 个渠道拉取失败，已保留原有模型，可在“选择”中手动增加模型`);
            else message.success("模型列表已更新");
        } finally {
            setLoadingModels(false);
        }
    };

	const updateLocalChannels = (channels: LocalModelChannel[]) => {
		const normalized = channels.length ? channels : normalizeLocalChannels({ baseUrl: config.baseUrl, apiKey: config.apiKey, models: config.models });
		const modelChannels = normalized.filter((channel) => !isWorkflowProtocol(channel.protocol));
        const models = uniqueModels(modelChannels.flatMap((channel) => channel.models));
        const nextImageModels = filterChannelModelsByCapability(modelChannels, "image");
        const nextVideoModels = filterChannelModelsByCapability(modelChannels, "video");
        const nextTextModels = filterChannelModelsByCapability(modelChannels, "text");
        const nextAudioModels = filterChannelModelsByCapability(modelChannels, "audio");
        const imageModel = nextImageModels.includes(config.imageModel) ? config.imageModel : nextImageModels[0] || "";
        const videoModel = nextVideoModels.includes(config.videoModel) ? config.videoModel : nextVideoModels[0] || "";
        const textModel = nextTextModels.includes(config.textModel) ? config.textModel : nextTextModels[0] || "";
        const audioModel = nextAudioModels.includes(config.audioModel) ? config.audioModel : nextAudioModels[0] || "";
        updateConfig("localChannels", normalized);
        updateConfig("models", models);
        updateConfig("imageModels", nextImageModels);
        updateConfig("videoModels", nextVideoModels);
        updateConfig("textModels", nextTextModels);
        updateConfig("audioModels", nextAudioModels);
        updateConfig("imageModel", imageModel);
        updateConfig("videoModel", videoModel);
        updateConfig("textModel", textModel);
        updateConfig("audioModel", audioModel);
        updateConfig("imageChannelId", channelIdForLocalModel(modelChannels, imageModel, config.imageChannelId, "image"));
        updateConfig("videoChannelId", channelIdForLocalModel(modelChannels, videoModel, config.videoChannelId, "video"));
        updateConfig("textChannelId", channelIdForLocalModel(modelChannels, textModel, config.textChannelId, "text"));
        updateConfig("audioChannelId", channelIdForLocalModel(modelChannels, audioModel, config.audioChannelId, "audio"));
        updateConfig("baseUrl", modelChannels[0]?.baseUrl || config.baseUrl);
        updateConfig("apiKey", modelChannels[0]?.apiKey || config.apiKey);
    };

    const patchLocalChannel = (id: string, patch: Partial<LocalModelChannel>) => {
        updateLocalChannels(normalizeLocalChannels(config).map((channel) => (channel.id === id ? { ...channel, ...patch } : channel)));
    };

    const addLocalChannel = () => {
        const id = "local-" + Date.now();
        updateLocalChannels([...normalizeLocalChannels(config), { id, protocol: "openai", name: "新渠道", baseUrl: modelChannelDefaultBaseUrls.openai, apiKey: "", models: [] }]);
        setActiveChannelId(id);
    };

    const removeLocalChannel = (id: string) => {
        const next = normalizeLocalChannels(config).filter((channel) => channel.id !== id);
        updateLocalChannels(next);
        if (activeChannelId === id) setActiveChannelId(next[0]?.id || "");
        void useChannelTranslationStore.getState().save(user?.id || "guest", id, "").catch((error) => message.error(error instanceof Error ? error.message : "删除传参配置失败"));
    };

    const loginTokenDance = (channelId: string) => {
        void startTokenDanceOAuth({ target: "local", channelId })
            .catch((error) => message.error(error instanceof Error ? error.message : "TokenDance 登录失败"));
    };

    const openLocalModelSelector = (channel: LocalModelChannel) => setModelSelectChannelId(channel.id);

    const closeLocalModelSelector = () => setModelSelectChannelId("");

    const confirmLocalModelSelector = async (models: string[], modelCapabilities: ModelCapabilities, source: string) => {
        if (!modelSelectChannelId) return;
        const accountId = user?.id || "guest";
        if (parameterTranslation !== undefined && source !== parameterTranslation) {
            if (token && !accountConfigRef.current.ready) throw new Error("账号配置尚未加载成功，请重新打开设置后保存传参配置");
            const latest = (await useChannelTranslationStore.getState().load(accountId))[modelSelectChannelId] || "";
            if (latest !== parameterTranslation) throw new Error("渠道传参配置已更新，请重新打开模型设置后保存");
            await useChannelTranslationStore.getState().save(accountId, modelSelectChannelId, source);
            if ((useUserStore.getState().user?.id || "guest") !== accountId) throw new Error("登录状态已变化");
        }
        patchLocalChannel(modelSelectChannelId, { models, modelCapabilities });
        closeLocalModelSelector();
    };

    const changePersonalWorkflows = (items: WorkflowEntry[]) => {
        if (!modelSelectChannel || !isWorkflowProtocol(modelSelectChannel.protocol)) return;
        const protocol = modelSelectChannel.protocol;
        setWorkflowEntries(items);
        patchLocalChannel(modelSelectChannel.id, { workflowSummaries: items.map(({ provider, kind, workflowId, title, capability, enabled }) => ({ provider, kind, workflowId, title, capability, enabled })) });
		void saveWorkflowChannel(user?.id || "guest", protocol, modelSelectChannel.id, items).catch((error) => {
			message.error(error instanceof Error ? error.message : "保存工作流配置失败");
        });
    };

    const syncPersonalWorkflows = async () => {
        if (!token || !user || !modelSelectChannel || !isWorkflowProtocol(modelSelectChannel.protocol)) {
            throw new Error("请先登录并选择工作流渠道");
        }
        const accountToken = token;
        const accountId = user.id;
        const channelId = modelSelectChannel.id;
        const protocol = modelSelectChannel.protocol;
        const entries = workflowEntries;
        if (useUserStore.getState().token !== accountToken || useUserStore.getState().user?.id !== accountId) {
            throw new Error("登录状态已变化");
		}
		const current = useConfigStore.getState().config;
		if (!current.workflowSyncTouched) throw new Error("账号配置仍在加载");
		await saveWorkflowChannel(accountId, protocol, channelId, entries);
        if (useUserStore.getState().token !== accountToken || useUserStore.getState().user?.id !== accountId) {
            throw new Error("登录状态已变化");
        }
        const channels = normalizeLocalChannels(current).filter((item) => isWorkflowProtocol(item.protocol));
        const keys = new Set(channels.map((item) => `${item.protocol}:${item.id}`));
        if (!keys.has(`${protocol}:${channelId}`)) throw new Error("工作流渠道已变化");
        const saved = (await listWorkflowChannels(accountId)).filter((item) => keys.has(`${item.protocol}:${item.channelId}`));
        if (useUserStore.getState().token !== accountToken || useUserStore.getState().user?.id !== accountId) {
            throw new Error("登录状态已变化");
        }
        const translations = await useChannelTranslationStore.getState().list(accountId, normalizeLocalChannels(current).map((channel) => channel.id));
        await syncUserModelConfig(accountToken, current, saved, translations);
        if (useUserStore.getState().token !== accountToken || useUserStore.getState().user?.id !== accountId) {
            throw new Error("登录状态已变化");
        }
        return channelId;
    };

    const finishWorkflowChannel = () => {
        if (!token || !user) {
            closeLocalModelSelector();
            return;
        }
        void syncPersonalWorkflows()
            .then(closeLocalModelSelector)
            .catch((error) => message.error(error instanceof Error ? error.message : "同步工作流配置失败"));
    };

    const fetchLocalModelList = async () => {
        if (!modelSelectChannel) return;
        if (!modelSelectChannel.baseUrl.trim() || !modelSelectChannel.apiKey.trim()) {
            message.error("请先填写该渠道的 Base URL 和 API Key");
            return;
        }
        return uniqueModels(await fetchImageModels(configForLocalChannel(config, modelSelectChannel)));
    };


    const measureStorage = async (provider: UserStorageProvider) => {
        if (!token) {
            message.warning("请先登录后再统计容量");
            return;
        }
        setMeasuringStorageType(provider.type);
        try {
            const result = await measureUserStorageProvider(token, provider);
            const usageText = formatBytes(result.bytes) + " / " + formatBytes(result.limitBytes) + (result.overLimit ? "，已达到上限" : "");
            if (provider.type === "webdav") {
                setWebDAVStorageUsageText(usageText);
                if (result.overLimit) {
                    const next = { ...userWebDAVStorage, enabled: false };
                    setUserWebDAVStorage(next);
                    saveUserWebDAVStorageProvider(next);
                }
            } else {
                setStorageUsageText(usageText);
                if (result.overLimit) {
                    const next = { ...userStorage, enabled: false };
                    setUserStorage(next);
                    saveUserStorageProvider(next);
                }
            }
            message.success("容量统计完成");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "容量统计失败");
        } finally {
            setMeasuringStorageType(null);
        }
    };

    return (
        <>
            <Modal
                title={
                    <div className="flex flex-wrap items-center justify-between gap-3">
                        <span className="text-base font-semibold">模型与设置</span>
                        {allowCustomChannel && canUseRemoteChannel ? (
                            <Segmented
                                size="small"
                                value={effectiveMode}
                                onChange={(value) => {
                                    const mode = value as AiConfig["channelMode"];
                                    updateConfig("channelMode", mode);
                                    setSelectedSection(mode === "local" ? "channels" : "models");
                                }}
                                options={[
                                    { label: "本地直连", value: "local" },
                                    { label: "云端渠道", value: "remote" },
                                ]}
                            />
                        ) : null}
                    </div>
                }
                open={isConfigOpen}
                width={1080}
                centered
                onCancel={() => setConfigDialogOpen(false)}
                styles={{
                    container: { padding: 0, overflow: "hidden" },
                    header: { margin: 0, padding: "14px 52px 14px 24px", borderBottom: "1px solid var(--ant-color-border-secondary)" },
                    body: { padding: 0 },
                    footer: { margin: 0, padding: "12px 24px", borderTop: "1px solid var(--ant-color-border-secondary)" },
                }}
                footer={
                    <div className="flex items-center justify-between gap-3">
                        <span className="text-xs text-stone-500 dark:text-stone-400">
                            {effectiveMode === "local"
                                ? `本地直连 · ${localChannels.length} 个渠道 · 共 ${config.models.length} 个模型`
                                : `云端渠道 · 当前可用 ${modelChannel?.availableModels.length || 0} 个模型`}
                        </span>
                        <Button type="primary" loading={savingConfig} onClick={() => void finishConfig()}>
                            完成
                        </Button>
                    </div>
                }
            >
                <div className="flex h-[min(76vh,660px)] min-h-0 flex-col md:flex-row">
                    <aside className="flex shrink-0 gap-1 overflow-x-auto border-b border-stone-200 px-3 py-2.5 md:w-44 md:flex-col md:overflow-x-visible md:overflow-y-auto md:border-r md:border-b-0 md:p-3 dark:border-stone-800">
                        {visibleSections.map(({ key, label, icon: Icon, activeDot }) => {
                            const active = activeSection === key;
                            return (
                                <button
                                    key={key}
                                    type="button"
                                    onClick={() => setSelectedSection(key)}
                                    className={`flex shrink-0 cursor-pointer items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm transition-colors ${
                                        active
                                            ? "bg-stone-200/80 text-stone-950 dark:bg-white/[0.08] dark:text-white"
                                            : "text-stone-600 hover:bg-stone-100 hover:text-stone-950 dark:text-stone-400 dark:hover:bg-white/[0.04] dark:hover:text-white"
                                    }`}
                                >
                                    <Icon className="size-4 shrink-0" />
                                    <span className="whitespace-nowrap">{label}</span>
                                    {activeDot ? <span className="ml-auto size-1.5 shrink-0 rounded-full bg-emerald-500" /> : null}
                                </button>
                            );
                        })}
                    </aside>

                    <div className="thin-scrollbar min-h-0 min-w-0 flex-1 overflow-y-auto p-5 md:p-6">
                        <Form layout="vertical" requiredMark={false}>
                            {activeSection === "channels" && activeChannel ? (
                                <div className="space-y-5">
                                    <div className="flex items-center gap-2">
                                        <div
                                            onWheel={(event) => {
                                                if (event.deltaY && event.currentTarget.scrollWidth > event.currentTarget.clientWidth) {
                                                    event.preventDefault();
                                                    event.currentTarget.scrollLeft += event.deltaY;
                                                }
                                            }}
                                            className="thin-scrollbar flex min-w-0 flex-1 items-center gap-2 overflow-x-auto py-0.5"
                                        >
                                            {localChannels.map((channel) => {
                                                const selected = channel.id === activeChannel.id;
                                                const workflow = isWorkflowProtocol(channel.protocol);
                                                const ready = workflow ? Boolean(channel.workflowSummaries?.length) : Boolean(channel.baseUrl.trim() && channel.apiKey.trim());
                                                const countLabel = workflow ? `${channel.workflowSummaries?.length || 0} 工作流` : `${channel.models.length} 模型`;
                                                return (
                                                    <button
                                                        key={channel.id}
                                                        type="button"
                                                        onClick={() => setActiveChannelId(channel.id)}
                                                        className={`inline-flex shrink-0 cursor-pointer items-center gap-2 rounded-lg border px-3 py-1.5 text-sm transition-colors ${
                                                            selected
                                                                ? "border-stone-900 bg-stone-100 text-stone-950 dark:border-stone-300 dark:bg-stone-800 dark:text-stone-50"
                                                                : "border-stone-300/80 bg-transparent text-stone-700 hover:border-stone-400 hover:bg-stone-50 dark:border-stone-700/80 dark:text-stone-300 dark:hover:border-stone-500 dark:hover:bg-stone-900"
                                                        }`}
                                                    >
                                                        <span className={`size-1.5 shrink-0 rounded-full ${ready ? "bg-emerald-500" : "bg-stone-400/70"}`} />
                                                        <span className="max-w-36 truncate font-medium">{channel.name || "未命名渠道"}</span>
                                                        <span className="text-xs text-stone-500 dark:text-stone-400">{countLabel}</span>
                                                    </button>
                                                );
                                            })}
                                        </div>
                                        <div className="flex shrink-0 items-center gap-2">
                                            <Button size="small" icon={<Plus className="size-3.5" />} onClick={addLocalChannel}>
                                                新增渠道
                                            </Button>
                                            <Button size="small" icon={<RefreshCw className="size-3.5" />} loading={loadingModels} onClick={() => void refreshModels()}>
                                                拉取全部渠道
                                            </Button>
                                        </div>
                                    </div>

                                    <div className="space-y-4 rounded-xl border border-stone-200 bg-stone-50/60 p-4 dark:border-stone-800 dark:bg-stone-900/40">
                                        <div className={`grid gap-3 ${isWorkflowProtocol(activeChannel.protocol) ? "md:grid-cols-2" : "md:grid-cols-[minmax(0,1fr)_170px_minmax(0,1.4fr)]"}`}>
                                            <Form.Item label="渠道名称" style={{ marginBottom: 0 }}>
                                                <Input value={activeChannel.name} placeholder="例如：88API、Gemini" onChange={(event) => patchLocalChannel(activeChannel.id, { name: event.target.value })} />
                                            </Form.Item>
                                            <Form.Item label="协议类型" style={{ marginBottom: 0 }}>
                                                <Select
                                                    value={activeChannel.protocol}
                                                    options={modelChannelProtocolOptions}
                                                    onChange={(protocol: LocalModelChannel["protocol"]) => patchLocalChannel(activeChannel.id, { protocol, baseUrl: modelChannelDefaultBaseUrls[protocol] })}
                                                />
                                            </Form.Item>
                                            {!isWorkflowProtocol(activeChannel.protocol) ? (
                                                <Form.Item label="服务地址 (Base URL)" style={{ marginBottom: 0 }}>
                                                    <Input value={activeChannel.baseUrl} placeholder="https://api.example.com" onChange={(event) => patchLocalChannel(activeChannel.id, { baseUrl: event.target.value })} />
                                                </Form.Item>
                                            ) : null}
                                        </div>
                                        {isWorkflowProtocol(activeChannel.protocol) ? (
                                            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed border-stone-300 px-4 py-3 dark:border-stone-700">
                                                <div className="text-xs text-stone-500 dark:text-stone-400">
                                                    已保存 {activeChannel.workflowSummaries?.length || 0} 条工作流，连接信息与工作流节点在配置面板中管理。
                                                </div>
                                                <div className="flex items-center gap-2">
                                                    <Button type="primary" size="small" onClick={() => openLocalModelSelector(activeChannel)}>
                                                        配置工作流
                                                    </Button>
                                                    <Button size="small" danger icon={<Trash2 className="size-3.5" />} disabled={localChannels.length === 1} onClick={() => removeLocalChannel(activeChannel.id)}>
                                                        删除
                                                    </Button>
                                                </div>
                                            </div>
                                        ) : (
                                            <>
                                                <Form.Item label="API Key">
                                                    <div className="flex flex-wrap items-center gap-2 md:flex-nowrap">
                                                        <Input.Password className="min-w-0 flex-1" value={activeChannel.apiKey} placeholder="填写该渠道的 API Key" onChange={(event) => patchLocalChannel(activeChannel.id, { apiKey: event.target.value })} />
                                                        <Button type="primary" icon={<RefreshCw className="size-3.5" />} onClick={() => openLocalModelSelector(activeChannel)}>
                                                            拉取与选择模型
                                                        </Button>
                                                        {activeChannel.protocol === "tokendance" ? (
                                                            <Button onClick={() => void loginTokenDance(activeChannel.id)}>TokenDance 登录</Button>
                                                        ) : activeApiKeyUrl ? (
                                                            <Button icon={<ExternalLink className="size-3.5" />} href={activeApiKeyUrl} target="_blank">
                                                                获取 Key
                                                            </Button>
                                                        ) : null}
                                                        <Button danger icon={<Trash2 className="size-3.5" />} disabled={localChannels.length === 1} onClick={() => removeLocalChannel(activeChannel.id)} />
                                                    </div>
                                                </Form.Item>
                                                <div className="flex flex-wrap items-center gap-1.5 border-t border-stone-200/80 pt-3 text-xs text-stone-500 dark:border-stone-800 dark:text-stone-400">
                                                    <span>已保存 {activeChannel.models.length} 个模型</span>
                                                    {activeChannel.models.length ? (
                                                        <>
                                                            <span className="mx-1 opacity-40">·</span>
                                                            {activeChannel.models.slice(0, 5).map((model) => (
                                                                <span key={model} className="rounded bg-stone-200/70 px-1.5 py-0.5 text-[11px] text-stone-700 dark:bg-stone-800 dark:text-stone-300">
                                                                    {model}
                                                                </span>
                                                            ))}
                                                            {activeChannel.models.length > 5 ? <span className="text-[11px]">+{activeChannel.models.length - 5}</span> : null}
                                                        </>
                                                    ) : (
                                                        <span className="opacity-75">· 填写 API Key 后点击「拉取与选择模型」即可勾选和分类模型</span>
                                                    )}
                                                </div>
                                            </>
                                        )}
                                    </div>

                                    <div className="space-y-3">
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                            <div>
                                                <div className="text-sm font-medium">预设渠道快捷填入</div>
                                                <div className="mt-0.5 text-xs text-stone-500 dark:text-stone-400">点击卡片直接填入上方当前渠道的名称、协议和服务地址</div>
                                            </div>
                                            <div className="flex flex-wrap gap-1">
                                                {protocolFilterOptions.map((option) => (
                                                    <button
                                                        key={option.key}
                                                        type="button"
                                                        onClick={() => setProtocolFilter(option.key)}
                                                        className={`cursor-pointer rounded-md px-2.5 py-1 text-xs transition-colors ${
                                                            protocolFilter === option.key
                                                                ? "bg-stone-200 font-medium text-stone-950 dark:bg-stone-800 dark:text-stone-100"
                                                                : "text-stone-500 hover:bg-stone-100 hover:text-stone-900 dark:text-stone-400 dark:hover:bg-stone-900 dark:hover:text-stone-100"
                                                        }`}
                                                    >
                                                        {option.label}
                                                    </button>
                                                ))}
                                            </div>
                                        </div>
                                        <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                                            {filteredPresets.map((preset) => {
                                                const matched = activeChannel.protocol === preset.protocol && (!preset.baseUrl || activeBaseUrl === preset.baseUrl);
                                                const workflow = isWorkflowProtocol(preset.protocol);
                                                return (
                                                    <div
                                                        key={preset.id}
                                                        role="button"
                                                        tabIndex={0}
                                                        onClick={() => patchLocalChannel(activeChannel.id, { name: preset.name, protocol: preset.protocol, baseUrl: preset.baseUrl })}
                                                        onKeyDown={(event) => {
                                                            if (event.key === "Enter" || event.key === " ") {
                                                                event.preventDefault();
                                                                patchLocalChannel(activeChannel.id, { name: preset.name, protocol: preset.protocol, baseUrl: preset.baseUrl });
                                                            }
                                                        }}
                                                        className={`group flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors ${
                                                            matched
                                                                ? "border-stone-900 bg-stone-100/90 dark:border-stone-200 dark:bg-stone-800/80"
                                                                : "border-stone-200 hover:border-stone-400 hover:bg-stone-50 dark:border-stone-800 dark:hover:border-stone-600 dark:hover:bg-stone-900/70"
                                                        }`}
                                                    >
                                                        {preset.icon ? (
                                                            <img src={preset.icon} alt="" className={`size-8 shrink-0 rounded-md object-contain ${preset.invertInDark ? "dark:invert" : ""} ${preset.id === "ucloud" || preset.id === "metaso" ? "dark:bg-stone-100 dark:p-0.5" : ""}`} />
                                                        ) : (
                                                            <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-stone-100 text-xs font-semibold text-stone-500 dark:bg-stone-800/80 dark:text-stone-400">
                                                                {preset.name.slice(0, 1).toUpperCase()}
                                                            </span>
                                                        )}
                                                        <div className="min-w-0 flex-1">
                                                            <div className="flex items-center justify-between gap-2">
                                                                <div className="flex min-w-0 items-baseline gap-1.5">
                                                                    <span className="shrink-0 text-sm font-medium">{preset.name}</span>
                                                                    {preset.description ? <span className="truncate text-xs text-stone-500 dark:text-stone-400">{protocolHostLabel(preset.baseUrl, workflow)}</span> : null}
                                                                </div>
                                                                <div className="flex shrink-0 items-center gap-1.5">
                                                                    {workflow ? (
                                                                        <span className="rounded bg-stone-200/80 px-1.5 py-0.5 text-[10px] text-stone-600 dark:bg-stone-700/80 dark:text-stone-300">工作流</span>
                                                                    ) : preset.protocol === "tokendance" ? (
                                                                        <span className="rounded bg-stone-200/80 px-1.5 py-0.5 text-[10px] text-stone-600 dark:bg-stone-700/80 dark:text-stone-300">OAuth</span>
                                                                    ) : null}
                                                                    {preset.apiKeyUrl ? (
                                                                        <a
                                                                            href={preset.apiKeyUrl}
                                                                            target="_blank"
                                                                            rel="noreferrer"
                                                                            title={`获取 ${preset.name} API Key`}
                                                                            onClick={(event) => event.stopPropagation()}
                                                                            className="inline-flex size-5 items-center justify-center rounded text-stone-400 transition-colors hover:bg-stone-200 hover:text-stone-900 dark:hover:bg-stone-700 dark:hover:text-stone-100"
                                                                        >
                                                                            <ExternalLink className="size-3" />
                                                                        </a>
                                                                    ) : null}
                                                                    {matched ? <Check className="size-3.5 text-stone-900 dark:text-stone-100" /> : null}
                                                                </div>
                                                            </div>
                                                            <div className="mt-0.5 truncate text-xs text-stone-500 dark:text-stone-400" title={preset.description}>{preset.description || protocolHostLabel(preset.baseUrl, workflow)}</div>
                                                        </div>
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    </div>
                                </div>
                            ) : null}

                            {activeSection === "models" ? (
                                <div className="space-y-5">
                                    <div>
                                        <h3 className="m-0 text-base font-semibold">默认模型</h3>
                                        <p className="m-0 mt-1 text-xs text-stone-500 dark:text-stone-400">为画布和各创作工作台指定默认使用的模型，单个节点仍可单独切换。</p>
                                    </div>
                                    {effectiveMode === "remote" ? (
                                        <div className="rounded-xl border border-stone-200 bg-stone-50/70 px-4 py-3 text-sm dark:border-stone-800 dark:bg-stone-900/50">
                                            <div className="font-medium text-stone-900 dark:text-stone-100">云端渠道运行中</div>
                                            <div className="mt-1 text-xs text-stone-500 dark:text-stone-400">由系统后台渠道转发请求，当前可用 {modelChannel?.availableModels.length || 0} 个模型。</div>
                                        </div>
                                    ) : null}
                                    <div className="grid gap-4 md:grid-cols-2">
                                        {modelGroups.map((group) => (
                                            <Form.Item key={group.modelKey} label={group.defaultLabel} style={{ marginBottom: 0 }}>
                                                <ModelPicker
                                                    config={modelConfig}
                                                    value={modelConfig[group.modelKey]}
                                                    channelId={modelConfig[group.channelKey]}
                                                    workflowRef={group.workflowKey ? modelConfig[group.workflowKey] : undefined}
                                                    onWorkflowChange={group.workflowKey ? (ref) => updateConfig(group.workflowKey!, ref) : undefined}
                                                    onChange={(model, channelId) => {
                                                        updateConfig(group.modelKey, model);
                                                        if (channelId) updateConfig(group.channelKey, channelId);
                                                    }}
                                                    capability={group.capability}
                                                    fullWidth
                                                />
                                            </Form.Item>
                                        ))}
                                    </div>
                                    {effectiveMode === "local" ? (
                                        <div className="border-t border-stone-200 pt-5 dark:border-stone-800">
                                            <Form.Item label="系统提示词" extra="本地直连模式下作为文本请求的默认系统提示词。" style={{ marginBottom: 0 }}>
                                                <Input.TextArea rows={4} value={config.systemPrompt} placeholder="例如：你是一位擅长电影感写实摄影的视觉导演。" onChange={(event) => updateConfig("systemPrompt", event.target.value)} />
                                            </Form.Item>
                                        </div>
                                    ) : null}
                                </div>
                            ) : null}

                            {activeSection === "audio" ? (
                                <div className="space-y-5">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                        <div>
                                            <h3 className="m-0 text-base font-semibold">音频设置</h3>
                                            <p className="m-0 mt-1 text-xs text-stone-500 dark:text-stone-400">参数项会跟随当前默认音频模型自动适配。</p>
                                        </div>
                                        <span className="rounded-md bg-stone-100 px-2.5 py-1 text-xs text-stone-600 dark:bg-stone-900 dark:text-stone-300">
                                            当前音频模型：{modelConfig.audioModel || "未选择"}
                                        </span>
                                    </div>
                                    <div className="grid gap-4 md:grid-cols-2">
                                        {geminiTts ? (
                                            <Form.Item label="默认 Gemini 音色" style={{ marginBottom: 0 }}>
                                                <Select showSearch optionFilterProp="label" value={normalizeGeminiTtsVoice(config.geminiTtsVoice)} options={geminiTtsVoiceOptions} onChange={(value) => updateConfig("geminiTtsVoice", value)} />
                                            </Form.Item>
                                        ) : isMimoPresetTtsModel(config.audioModel) ? (
                                            <Form.Item label="默认 MiMo 音色" style={{ marginBottom: 0 }}>
                                                <Select value={config.mimoTtsVoice} options={[...mimoTtsVoiceOptions]} onChange={(value) => updateConfig("mimoTtsVoice", value)} />
                                            </Form.Item>
                                        ) : isMimoVoiceDesignModel(config.audioModel) ? (
                                            <Form.Item label="默认音色描述" style={{ marginBottom: 0 }}>
                                                <Input value={config.mimoVoiceDesignPrompt} placeholder="例如：年轻女性，声音清亮自然，有亲和力。" onChange={(event) => updateConfig("mimoVoiceDesignPrompt", event.target.value)} />
                                            </Form.Item>
                                        ) : isMimoTtsModel(config.audioModel) ? null : (
                                            <Form.Item label="默认音频声音" style={{ marginBottom: 0 }}>
                                                {ucloudTts ? <UCloudTtsVoiceSelect config={audioConfig} model={config.audioModel} value={config.ucloudTtsVoice} enabled={isConfigOpen} onChange={(value) => updateConfig("ucloudTtsVoice", value)} /> : grokTts ? <GrokTtsVoiceSelect config={audioConfig} model={config.audioModel} value={config.grokTtsVoice} enabled={isConfigOpen} onChange={(value) => updateConfig("grokTtsVoice", value)} /> : officialMiniMaxTts ? <MiniMaxTtsVoiceSelect config={audioConfig} model={config.audioModel} value={normalizeMiniMaxTtsVoice(config.miniMaxTtsVoice)} enabled={isConfigOpen} onChange={(value) => updateConfig("miniMaxTtsVoice", value)} /> : <Select showSearch={miniMaxTts} optionFilterProp="label" value={glmTts ? normalizeGlmTtsVoice(config.glmTtsVoice) : miniMaxTts ? normalizeMiniMaxTtsVoice(config.miniMaxTtsVoice) : config.audioVoice} options={glmTts ? glmTtsVoiceOptions : miniMaxTts ? miniMaxTtsVoiceOptions : audioVoiceOptions} onChange={(value) => updateConfig(glmTts ? "glmTtsVoice" : miniMaxTts ? "miniMaxTtsVoice" : "audioVoice", value)} />}
                                            </Form.Item>
                                        )}
                                        {grokTts || ucloudTts ? (
                                            <Form.Item label="默认音频语言" style={{ marginBottom: 0 }}>
                                                <Select value={ucloudTts ? normalizeUCloudTtsLanguage(config.ucloudTtsLanguage, config.audioModel) : normalizeGrokTtsLanguage(config.grokTtsLanguage)} options={ucloudTts ? ucloudTtsLanguageOptions(config.audioModel) : grokTtsLanguageOptions} showSearch optionFilterProp="label" onChange={(value) => updateConfig(ucloudTts ? "ucloudTtsLanguage" : "grokTtsLanguage", value)} />
                                            </Form.Item>
                                        ) : null}
                                        {!geminiTts && !ucloudTts ? (
                                            <Form.Item label="默认音频格式" style={{ marginBottom: 0 }}>
                                                <Select value={isMimoTtsModel(config.audioModel) ? config.mimoTtsFormat : glmTts ? normalizeGlmTtsFormat(config.glmTtsFormat) : miniMaxTts ? normalizeMiniMaxTtsFormat(config.miniMaxTtsFormat) : grokTts ? normalizeGrokTtsFormat(config.grokTtsFormat) : config.audioFormat} options={isMimoTtsModel(config.audioModel) ? [...mimoTtsFormatOptions] : glmTts ? glmTtsFormatOptions : miniMaxTts ? miniMaxTtsFormatOptions : grokTts ? grokTtsFormatOptions : audioFormatOptions} onChange={(value) => isMimoTtsModel(config.audioModel) ? updateConfig("mimoTtsFormat", value) : updateConfig(glmTts ? "glmTtsFormat" : miniMaxTts ? "miniMaxTtsFormat" : grokTts ? "grokTtsFormat" : "audioFormat", value)} />
                                            </Form.Item>
                                        ) : null}
                                        {!geminiTts && !isMimoTtsModel(config.audioModel) ? (
                                            <Form.Item label="默认音频语速" style={{ marginBottom: 0 }}>
                                                <Input
                                                    type="number"
                                                    min={glmTts || miniMaxTts || ucloudTts ? 0.5 : grokTts ? 0.7 : 0.25}
                                                    max={glmTts || miniMaxTts || ucloudTts ? 2 : grokTts ? 1.5 : 4}
                                                    step={0.05}
                                                    value={glmTts ? config.glmTtsSpeed : miniMaxTts ? config.miniMaxTtsSpeed : grokTts ? config.grokTtsSpeed : ucloudTts ? config.ucloudTtsSpeed : config.audioSpeed}
                                                    onChange={(event) => updateConfig(glmTts ? "glmTtsSpeed" : miniMaxTts ? "miniMaxTtsSpeed" : grokTts ? "grokTtsSpeed" : ucloudTts ? "ucloudTtsSpeed" : "audioSpeed", event.target.value)}
                                                    onBlur={(event) => updateConfig(glmTts ? "glmTtsSpeed" : miniMaxTts ? "miniMaxTtsSpeed" : grokTts ? "grokTtsSpeed" : ucloudTts ? "ucloudTtsSpeed" : "audioSpeed", glmTts || ucloudTts ? normalizeGlmTtsSpeed(event.target.value) : miniMaxTts ? normalizeMiniMaxTtsSpeed(event.target.value) : grokTts ? normalizeGrokTtsSpeed(event.target.value) : normalizeAudioSpeedValue(event.target.value))}
                                                />
                                            </Form.Item>
                                        ) : null}
                                    </div>
                                    {(!isMimoTtsModel(config.audioModel) || isMimoPresetTtsModel(config.audioModel) || isMimoVoiceCloneModel(config.audioModel)) && !glmTts && !grokTts && !miniMaxTts ? (
                                        <Form.Item label="默认音频指令" style={{ marginBottom: 0 }}>
                                            <Input.TextArea rows={3} value={config.audioInstructions} placeholder="例如：自然、温暖、适合旁白。" onChange={(event) => updateConfig("audioInstructions", event.target.value)} />
                                        </Form.Item>
                                    ) : null}
                                </div>
                            ) : null}

                            {activeSection === "canvas" ? (
                                <div className="space-y-5">
                                    <div>
                                        <h3 className="m-0 text-base font-semibold">画布与生成</h3>
                                        <p className="m-0 mt-1 text-xs text-stone-500 dark:text-stone-400">配置画布节点的默认生成策略与全局请求选项。</p>
                                    </div>
                                    <Form.Item label="已有内容的节点再次生成时">
                                        <Radio.Group value={config.nodeRegenerateBehavior} onChange={(event) => updateConfig("nodeRegenerateBehavior", event.target.value)} className="grid! w-full gap-3 md:grid-cols-2">
                                            {[
                                                { value: "overwrite", title: "覆盖当前节点", description: "直接替换该节点的内容和参数，想保留旧结果时，先复制或切换节点模式。" },
                                                { value: "new-node", title: "新建衍生节点", description: "保留当前节点，新建一个节点承接生成结果，适合做变体或分支。" },
                                            ].map((option) => (
                                                <label
                                                    key={option.value}
                                                    className={`flex cursor-pointer items-start gap-2.5 rounded-xl border p-3.5 transition-colors ${
                                                        config.nodeRegenerateBehavior === option.value
                                                            ? "border-stone-900 bg-stone-100/80 dark:border-stone-200 dark:bg-stone-800/70"
                                                            : "border-stone-200 hover:border-stone-400 dark:border-stone-800 dark:hover:border-stone-600"
                                                    }`}
                                                >
                                                    <Radio value={option.value} className="mt-0.5" />
                                                    <span>
                                                        <span className="block text-sm font-medium">{option.title}</span>
                                                        <span className="mt-1 block text-xs leading-5 text-stone-500 dark:text-stone-400">{option.description}</span>
                                                    </span>
                                                </label>
                                            ))}
                                        </Radio.Group>
                                    </Form.Item>
                                    <div className="max-w-xs">
                                        <Form.Item label="画布默认生图张数" extra="新建画布生图和配置节点默认使用，单个节点仍可单独覆盖。" style={{ marginBottom: 0 }}>
                                            <Input
                                                type="number"
                                                min={1}
                                                max={15}
                                                value={config.canvasImageCount}
                                                onChange={(event) => updateConfig("canvasImageCount", event.target.value)}
                                                onBlur={(event) => updateConfig("canvasImageCount", normalizeImageCount(event.target.value))}
                                            />
                                        </Form.Item>
                                    </div>
                                    <div className="grid gap-3 md:grid-cols-2">
                                        <FeatureSwitch title="流式传输" description="开启后请求中追加 stream，支持读取中间图片并避免长时间无数据。" checked={Boolean(config.streamImages)} onChange={(checked) => updateConfig("streamImages", checked ? "1" : "")} />
                                        <FeatureSwitch title="返回 Base64 图片" description="开启后 Image API 请求会追加 response_format: b64_json。" checked={Boolean(config.responseFormatB64Json)} onChange={(checked) => updateConfig("responseFormatB64Json", checked ? "1" : "")} />
                                        <FeatureSwitch title="Codex CLI 兼容模式" description="开启后减少不兼容参数，并追加防提示词改写前缀。" checked={Boolean(config.codexCli)} onChange={(checked) => updateConfig("codexCli", checked ? "1" : "")} />
                                        <FeatureSwitch title="视频音频生成" description="视频默认生成同步音频。" checked={config.videoGenerateAudio === "true"} onChange={(checked) => updateConfig("videoGenerateAudio", String(checked))} />
                                    </div>
                                </div>
                            ) : null}

                            {activeSection === "s3" && canUseUserStorageProvider ? (
                                <div className="space-y-5">
                                    <div className="flex flex-wrap items-start justify-between gap-3">
                                        <div>
                                            <h3 className="m-0 text-base font-semibold">S3 / R2 对象存储</h3>
                                            <p className="m-0 mt-1 text-xs text-stone-500 dark:text-stone-400">
                                                开启后，新生成图片和媒体文件会优先保存到你的 S3 兼容对象存储。
                                                {storageUsageText ? ` 当前容量：${storageUsageText}` : ""}
                                            </p>
                                        </div>
                                        <div className="flex items-center gap-3">
                                            <Button size="small" loading={measuringStorageType === "s3"} onClick={() => void measureStorage(userStorage)}>
                                                统计容量
                                            </Button>
                                            <Switch checked={userStorage.enabled} disabled={userWebDAVStorage.enabled} onChange={(enabled) => setUserStorage((value) => ({ ...value, enabled }))} />
                                        </div>
                                    </div>
                                    {userWebDAVStorage.enabled ? (
                                        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
                                            当前已启用 WebDAV 存储，S3 / R2 与 WebDAV 不能同时启用。
                                        </div>
                                    ) : null}
                                    <div className="grid gap-4 md:grid-cols-2">
                                        <Form.Item label="配置名称" style={{ marginBottom: 0 }}>
                                            <Input value={userStorage.name} placeholder="例如：Cloudflare R2" onChange={(event) => setUserStorage((value) => ({ ...value, name: event.target.value }))} />
                                        </Form.Item>
                                        <Form.Item label="上传服务地址 (Endpoint)" style={{ marginBottom: 0 }}>
                                            <Input value={userStorage.endpoint} placeholder="https://<account>.r2.cloudflarestorage.com" onChange={(event) => setUserStorage((value) => ({ ...value, endpoint: event.target.value }))} />
                                        </Form.Item>
                                        <Form.Item label="存储区域 (Region)" style={{ marginBottom: 0 }}>
                                            <Input value={userStorage.region} placeholder="R2 通常填写 auto" onChange={(event) => setUserStorage((value) => ({ ...value, region: event.target.value }))} />
                                        </Form.Item>
                                        <Form.Item label="存储桶名称 (Bucket)" style={{ marginBottom: 0 }}>
                                            <Input value={userStorage.bucket} placeholder="Bucket 名称" onChange={(event) => setUserStorage((value) => ({ ...value, bucket: event.target.value }))} />
                                        </Form.Item>
                                        <Form.Item label="Access Key ID" style={{ marginBottom: 0 }}>
                                            <Input value={userStorage.accessKeyId} placeholder="Access Key ID" onChange={(event) => setUserStorage((value) => ({ ...value, accessKeyId: event.target.value }))} />
                                        </Form.Item>
                                        <Form.Item label="Secret Access Key" style={{ marginBottom: 0 }}>
                                            <Input.Password value={userStorage.secretAccessKey} placeholder="Secret Access Key" onChange={(event) => setUserStorage((value) => ({ ...value, secretAccessKey: event.target.value }))} />
                                        </Form.Item>
                                        <Form.Item label="公开访问地址" style={{ marginBottom: 0 }}>
                                            <Input value={userStorage.publicBaseUrl} placeholder="https://pub-xxx.r2.dev" onChange={(event) => setUserStorage((value) => ({ ...value, publicBaseUrl: event.target.value }))} />
                                        </Form.Item>
                                        <Form.Item label="保存路径前缀" style={{ marginBottom: 0 }}>
                                            <Input value={userStorage.pathPrefix} placeholder="例如：images" onChange={(event) => setUserStorage((value) => ({ ...value, pathPrefix: event.target.value }))} />
                                        </Form.Item>
                                    </div>
                                    <div className="grid gap-3 md:grid-cols-2">
                                        <FeatureSwitch title="路径 / 子域名" description="开启后使用存储桶子域名方式，关闭则采用路径方式。" checked={userStorage.bucketInHost} onChange={(bucketInHost) => setUserStorage((value) => ({ ...value, bucketInHost }))} />
                                        <FeatureSwitch title="自动同步配置" description="登录后将当前 S3 / R2 配置同步保存到账号云端。" checked={config.syncStorageConfig} onChange={(checked) => updateConfig("syncStorageConfig", checked)} />
                                    </div>
                                </div>
                            ) : null}

                            {activeSection === "webdav" && canUseUserStorageProvider ? (
                                <div className="space-y-5">
                                    <div className="flex flex-wrap items-start justify-between gap-3">
                                        <div>
                                            <h3 className="m-0 text-base font-semibold">WebDAV 存储</h3>
                                            <p className="m-0 mt-1 text-xs text-stone-500 dark:text-stone-400">
                                                开启后，新生成图片和媒体文件会优先保存到你的 WebDAV。
                                                {webDAVStorageUsageText ? ` 当前容量：${webDAVStorageUsageText}` : ""}
                                            </p>
                                        </div>
                                        <div className="flex items-center gap-3">
                                            <Button size="small" loading={measuringStorageType === "webdav"} onClick={() => void measureStorage(userWebDAVStorage)}>
                                                统计容量
                                            </Button>
                                            <Switch checked={userWebDAVStorage.enabled} disabled={userStorage.enabled} onChange={(enabled) => setUserWebDAVStorage((value) => ({ ...value, enabled }))} />
                                        </div>
                                    </div>
                                    {userStorage.enabled ? (
                                        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
                                            当前已启用 S3 / R2 存储，WebDAV 与 S3 / R2 不能同时启用。
                                        </div>
                                    ) : null}
                                    <div className="grid gap-4 md:grid-cols-2">
                                        <Form.Item label="配置名称" style={{ marginBottom: 0 }}>
                                            <Input value={userWebDAVStorage.name} placeholder="例如：坚果云 / Alist" onChange={(event) => setUserWebDAVStorage((value) => ({ ...value, name: event.target.value }))} />
                                        </Form.Item>
                                        <Form.Item label="WebDAV 地址" style={{ marginBottom: 0 }}>
                                            <Input value={userWebDAVStorage.endpoint} placeholder="https://dav.example.com" onChange={(event) => setUserWebDAVStorage((value) => ({ ...value, endpoint: event.target.value }))} />
                                        </Form.Item>
                                        <Form.Item label="远程目录" style={{ marginBottom: 0 }}>
                                            <Input value={userWebDAVStorage.pathPrefix} placeholder="例如：infinite-canvas" onChange={(event) => setUserWebDAVStorage((value) => ({ ...value, pathPrefix: event.target.value }))} />
                                        </Form.Item>
                                        <Form.Item label="用户名" style={{ marginBottom: 0 }}>
                                            <Input value={userWebDAVStorage.username} placeholder="用户名" onChange={(event) => setUserWebDAVStorage((value) => ({ ...value, username: event.target.value }))} />
                                        </Form.Item>
                                        <Form.Item label="密码 / 应用密码" style={{ marginBottom: 0 }}>
                                            <Input.Password value={userWebDAVStorage.password} placeholder="密码 / 应用密码" onChange={(event) => setUserWebDAVStorage((value) => ({ ...value, password: event.target.value }))} />
                                        </Form.Item>
                                    </div>
                                    <div className="max-w-md">
                                        <FeatureSwitch title="自动同步配置" description="登录后将当前 WebDAV 配置同步保存到账号云端。" checked={config.syncWebDAVStorageConfig} onChange={(checked) => updateConfig("syncWebDAVStorageConfig", checked)} />
                                    </div>
                                </div>
                            ) : null}
                        </Form>
                        {activeSection === "prompts" && effectiveMode === "local" ? <PromptSourcesConfigPane /> : null}
                    </div>
                </div>
            </Modal>
            {modelSelectChannel && isWorkflowProtocol(modelSelectChannel.protocol) ? (
                <Modal title={`${modelSelectChannel.name || "工作流渠道"} · ${modelSelectChannel.protocol === "runninghub" ? "RunningHub" : "ComfyUI"} 工作流`} open width="75vw" centered onCancel={finishWorkflowChannel} footer={<Button type="primary" onClick={finishWorkflowChannel}>完成</Button>} styles={{ body: { maxHeight: "76vh", overflowY: "auto" } }}>
                    <WorkflowChannelPane key={`${user?.id || "guest"}:${modelSelectChannel.protocol}:${modelSelectChannel.id}`} channel={modelSelectChannel as WorkflowChannelSettings} workflows={workflowEntries} token={token || ""} onChannelChange={(patch) => patchLocalChannel(modelSelectChannel.id, patch)} onBridgeDeleted={(bridgeId) => {
                        const current = useConfigStore.getState().config;
                        updateLocalChannels(normalizeLocalChannels(current).map((channel) => channel.protocol === "comfyui" && channel.bridgeId === bridgeId ? { ...channel, bridgeId: "" } : channel));
                    }} onWorkflowsChange={changePersonalWorkflows} onBeforeTest={syncPersonalWorkflows} />
                </Modal>
            ) : modelSelectChannel ? (
                <ChannelModelSelectorModal
                    key={`${user?.id || "guest"}:${modelSelectChannel.id}`}
                    channel={modelSelectChannel}
                    parameterTranslation={parameterTranslation}
                    models={modelSelectChannel.models}
                    onCancel={closeLocalModelSelector}
                    onConfirm={confirmLocalModelSelector}
                    onFetchModels={fetchLocalModelList}
                />
            ) : null}
        </>
    );
}

function FeatureSwitch({ title, description, checked, onChange }: { title: string; description: string; checked: boolean; onChange: (checked: boolean) => void }) {
    return (
        <div className="rounded-lg border border-stone-200 px-3 py-2 dark:border-stone-800">
            <div className="flex items-center justify-between gap-3">
                <div className="text-sm font-medium">{title}</div>
                <Switch checked={checked} onChange={onChange} />
            </div>
            <div className="mt-1 text-xs leading-5 text-stone-500">{description}</div>
        </div>
    );
}

function configForLocalChannel(config: AiConfig, channel: LocalModelChannel): AiConfig {
    return {
        ...config,
        channelMode: "local",
        baseUrl: channel.baseUrl,
        apiKey: channel.apiKey,
        localChannels: [{ ...channel }],
        imageChannelId: channel.id,
        videoChannelId: channel.id,
        textChannelId: channel.id,
        audioChannelId: channel.id,
        model: channel.models[0] || config.model,
    };
}

function channelIdForLocalModel(channels: LocalModelChannel[], model: string, currentId: string, capability: ModelCapability) {
    const matching = channels.filter((channel) => !model || filterChannelModelsByCapability([channel], capability).includes(model));
    return matching.find((channel) => channel.id === currentId)?.id || matching[0]?.id || "";
}

function normalizeImageCount(value: string) {
    return String(Math.max(1, Math.min(15, Math.floor(Math.abs(Number(value)) || 3))));
}


function uniqueModels(models: string[]) {
    return Array.from(new Set(models.map((model) => model.trim()).filter(Boolean)));
}

function formatBytes(bytes: number) {
    if (bytes < 1024) return `${bytes}B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

function protocolHostLabel(baseUrl: string, workflow: boolean) {
    if (!baseUrl) return workflow ? "本地 / 自定义工作流服务" : "自定义服务地址";
    try {
        return new URL(baseUrl).host;
    } catch {
        return baseUrl;
    }
}
