"use client";

import { Select } from "antd";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { GrokTtsVoiceSelect } from "@/components/grok-tts-voice-select";
import { MiniMaxTtsVoiceSelect } from "@/components/minimax-tts-voice-select";
import { ImageSettingsTheme } from "@/components/image-settings-panel";
import { audioFormatOptions, audioSpeedLabel, audioVoiceOptions, glmTtsFormatOptions, glmTtsVoiceOptions, isGlmTtsModel, normalizeAudioFormatValue, normalizeAudioSpeedValue, normalizeAudioVoiceValue, normalizeGlmTtsFormat, normalizeGlmTtsSpeed, normalizeGlmTtsVoice } from "@/lib/audio-generation";
import { grokTtsFormatOptions, grokTtsLanguageOptions, isGrok2APITtsConfig, normalizeGrokTtsFormat, normalizeGrokTtsLanguage, normalizeGrokTtsSpeed } from "@/lib/grok-tts";
import { isMimoPresetTtsModel, isMimoTtsModel, isMimoVoiceCloneModel, isMimoVoiceDesignModel, mimoTtsFormatOptions, mimoTtsVoiceOptions, normalizeMimoTtsFormat, normalizeMimoTtsVoice } from "@/lib/mimo-tts";
import { isGeminiConfig, isGeminiTtsModel } from "@/lib/gemini";
import { geminiTtsVoiceOptions, normalizeGeminiTtsVoice } from "@/lib/gemini-tts";
import { isMiniMaxTtsConfig, miniMaxTtsFormatOptions, normalizeMiniMaxTtsFormat, normalizeMiniMaxTtsSpeed, normalizeMiniMaxTtsVoice } from "@/lib/minimax-tts";
import { miniMaxTtsVoiceOptions } from "@/lib/minimax-tts-voices";
import { type CanvasTheme } from "@/lib/canvas-theme";
import { fetchUCloudTtsVoices, isUCloudAudioConfig, normalizeUCloudTtsLanguage, ucloudTtsLanguageOptions, type UCloudTtsVoice } from "@/services/api/ucloud";
import { channelIdForActiveModel, channelProtocolForConfig, localChannelForActiveModel, type AiConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";

const speedOptions = ["0.75", "1", "1.25", "1.5"];

export type AudioSettingKey = "audioVoice" | "audioFormat" | "audioSpeed" | "audioInstructions" | "grokTtsVoice" | "grokTtsLanguage" | "grokTtsFormat" | "grokTtsSpeed" | "glmTtsVoice" | "glmTtsFormat" | "glmTtsSpeed" | "mimoTtsVoice" | "mimoTtsFormat" | "mimoVoiceDesignPrompt" | "geminiTtsVoice" | "miniMaxTtsVoice" | "miniMaxTtsFormat" | "miniMaxTtsSpeed" | "ucloudTtsVoice" | "ucloudTtsLanguage" | "ucloudTtsSpeed";

type AudioSettingsPanelProps = {
    config: AiConfig;
    onConfigChange: (key: AudioSettingKey, value: string) => void;
    theme: CanvasTheme;
    showTitle?: boolean;
    className?: string;
};

export function AudioSettingsPanel({ config, onConfigChange, theme, showTitle = true, className = "w-[320px] space-y-4 rounded-2xl px-1 py-0.5" }: AudioSettingsPanelProps) {
    const model = config.model || config.audioModel || "";
    const grok = isGrok2APITtsConfig(config, model);
    const gemini = isGeminiTtsModel(model) && isGeminiConfig(config, model);
    const miniMax = isMiniMaxTtsConfig(config, model);
    const ucloud = isUCloudAudioConfig(config, model);

    return (
        <ImageSettingsTheme theme={theme}>
            <div className={className} style={{ color: theme.node.text }} onMouseDown={(event) => event.stopPropagation()}>
                {showTitle ? <div className="text-lg font-semibold">音频设置</div> : null}
                {gemini ? <GeminiAudioSettings config={config} onConfigChange={onConfigChange} theme={theme} /> : isMimoTtsModel(model) ? <MiMoAudioSettings config={config} model={model} onConfigChange={onConfigChange} theme={theme} /> : <AudioSpeechSettings config={config} model={model} glm={isGlmTtsModel(model)} grok={grok} miniMax={miniMax} ucloud={ucloud} onConfigChange={onConfigChange} theme={theme} />}
            </div>
        </ImageSettingsTheme>
    );
}

function GeminiAudioSettings({ config, onConfigChange, theme }: { config: AiConfig; onConfigChange: AudioSettingsPanelProps["onConfigChange"]; theme: CanvasTheme }) {
    return (
        <SettingGroup title="声音" color={theme.node.muted}>
            <Select className="w-full" showSearch optionFilterProp="label" value={normalizeGeminiTtsVoice(config.geminiTtsVoice)} options={geminiTtsVoiceOptions} onChange={(value) => onConfigChange("geminiTtsVoice", value)} />
        </SettingGroup>
    );
}

function MiMoAudioSettings({ config, model, onConfigChange, theme }: { config: AiConfig; model: string; onConfigChange: AudioSettingsPanelProps["onConfigChange"]; theme: CanvasTheme }) {
    const format = normalizeMimoTtsFormat(config.mimoTtsFormat);

    return (
        <>
            {isMimoPresetTtsModel(model) ? (
                <SettingGroup title="声音" color={theme.node.muted}>
                    <div className="grid grid-cols-4 gap-2.5">
                        {mimoTtsVoiceOptions.map((item) => (
                            <OptionPill key={item.value} selected={normalizeMimoTtsVoice(config.mimoTtsVoice) === item.value} theme={theme} onClick={() => onConfigChange("mimoTtsVoice", item.value)}>
                                {item.label}
                            </OptionPill>
                        ))}
                    </div>
                </SettingGroup>
            ) : null}
            {isMimoVoiceDesignModel(model) ? (
                <SettingGroup title="音色描述" color={theme.node.muted}>
                    <textarea
                        value={config.mimoVoiceDesignPrompt || ""}
                        placeholder="例如：年轻女性，声音清亮自然，有亲和力。"
                        className="thin-scrollbar h-24 w-full resize-none rounded-xl border bg-transparent px-3 py-2 text-sm leading-5 outline-none"
                        style={{ borderColor: theme.node.stroke, color: theme.node.text }}
                        onChange={(event) => onConfigChange("mimoVoiceDesignPrompt", event.target.value)}
                        onMouseDown={(event) => event.stopPropagation()}
                    />
                </SettingGroup>
            ) : null}
            <SettingGroup title="格式" color={theme.node.muted}>
                <div className="grid grid-cols-3 gap-2.5">
                    {mimoTtsFormatOptions.map((item) => (
                        <OptionPill key={item.value} selected={format === item.value} theme={theme} onClick={() => onConfigChange("mimoTtsFormat", item.value)}>
                            {item.label}
                        </OptionPill>
                    ))}
                </div>
            </SettingGroup>
            {isMimoPresetTtsModel(model) || isMimoVoiceCloneModel(model) ? (
                <SettingGroup title="声音指令" color={theme.node.muted}>
                    <textarea
                        value={config.audioInstructions || ""}
                        placeholder="例如：语速轻快，语气兴奋，结尾略微上扬。"
                        className="thin-scrollbar h-20 w-full resize-none rounded-xl border bg-transparent px-3 py-2 text-sm leading-5 outline-none"
                        style={{ borderColor: theme.node.stroke, color: theme.node.text }}
                        onChange={(event) => onConfigChange("audioInstructions", event.target.value)}
                        onMouseDown={(event) => event.stopPropagation()}
                    />
                </SettingGroup>
            ) : null}
        </>
    );
}

export function UCloudTtsVoiceSelect({ config, model, value, onChange, enabled = true }: { config: AiConfig; model: string; value: string; onChange: (value: string) => void; enabled?: boolean }) {
    const configRef = useRef(config);
    const token = useUserStore((state) => state.token);
    const [voices, setVoices] = useState<UCloudTtsVoice[]>([]);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState("");
    const [reload, setReload] = useState(0);
    configRef.current = config;
    const requestConfig = { ...config, model, audioModel: model };
    const localChannel = localChannelForActiveModel(requestConfig);
    const requestKey = `${config.channelMode}|${channelIdForActiveModel(requestConfig)}|${model}|${localChannel?.baseUrl || config.baseUrl}|${localChannel?.apiKey || ""}|${token}`;

    useEffect(() => {
        if (!enabled) return;
        let active = true;
        setLoading(true);
        setError("");
        void fetchUCloudTtsVoices(configRef.current, model)
            .then((items) => { if (active) setVoices(items); })
            .catch((reason) => { if (active) setError(reason instanceof Error ? reason.message : "音色读取失败"); })
            .finally(() => { if (active) setLoading(false); });
        return () => { active = false; };
    }, [enabled, model, reload, requestKey]);

    const options = voices.map((v) => ({ value: `${v.kind}:${v.voice_id}`, label: v.kind === "custom" ? `${v.name}（自定义）` : v.name }));
    const selected = value.startsWith("preset:") || value.startsWith("custom:") ? value : options[0]?.value;
    if (selected && !options.some((item) => item.value === selected)) options.unshift({ value: selected, label: selected.replace(/^(preset|custom):/, "") });

    return <Select className="w-full" value={selected} placeholder="默认预设音色" options={options} loading={loading} showSearch optionFilterProp="label" styles={{ popup: { root: { zIndex: 1300 } } }} getPopupContainer={(trigger) => trigger.closest<HTMLElement>(".canvas-image-settings-popover") || document.body} notFoundContent={loading ? "正在读取音色…" : error || "暂无可用音色"} onOpenChange={(open) => { if (open && error) setReload((v) => v + 1); }} onChange={onChange} />;
}

function AudioSpeechSettings({ config, model, glm, grok, miniMax, ucloud, onConfigChange, theme }: { config: AiConfig; model: string; glm: boolean; grok: boolean; miniMax: boolean; ucloud: boolean; onConfigChange: AudioSettingsPanelProps["onConfigChange"]; theme: CanvasTheme }) {
    const officialMiniMax = miniMax && channelProtocolForConfig({ ...config, model, audioModel: model }) === "minimax";
    const voice = glm ? normalizeGlmTtsVoice(config.glmTtsVoice) : miniMax ? normalizeMiniMaxTtsVoice(config.miniMaxTtsVoice) : grok ? config.grokTtsVoice || "eve" : normalizeAudioVoiceValue(config.audioVoice);
    const format = glm ? normalizeGlmTtsFormat(config.glmTtsFormat) : miniMax ? normalizeMiniMaxTtsFormat(config.miniMaxTtsFormat) : grok ? normalizeGrokTtsFormat(config.grokTtsFormat) : normalizeAudioFormatValue(config.audioFormat);
    const speed = glm ? normalizeGlmTtsSpeed(config.glmTtsSpeed) : miniMax ? normalizeMiniMaxTtsSpeed(config.miniMaxTtsSpeed) : grok ? normalizeGrokTtsSpeed(config.grokTtsSpeed) : ucloud ? normalizeGlmTtsSpeed(config.ucloudTtsSpeed) : normalizeAudioSpeedValue(config.audioSpeed);
    const voiceOptions = glm ? glmTtsVoiceOptions : audioVoiceOptions;
    const formatOptions = glm ? glmTtsFormatOptions : miniMax ? miniMaxTtsFormatOptions : grok ? grokTtsFormatOptions : audioFormatOptions;
    const voiceKey: AudioSettingKey = glm ? "glmTtsVoice" : "audioVoice";
    const formatKey: AudioSettingKey = glm ? "glmTtsFormat" : miniMax ? "miniMaxTtsFormat" : grok ? "grokTtsFormat" : "audioFormat";
    const speedKey: AudioSettingKey = glm ? "glmTtsSpeed" : miniMax ? "miniMaxTtsSpeed" : grok ? "grokTtsSpeed" : ucloud ? "ucloudTtsSpeed" : "audioSpeed";

    return (
        <>
            <SettingGroup title="声音" color={theme.node.muted}>
                {ucloud ? <UCloudTtsVoiceSelect config={config} model={model} value={config.ucloudTtsVoice || ""} onChange={(value) => onConfigChange("ucloudTtsVoice", value)} /> : grok ? <GrokTtsVoiceSelect config={config} model={model} value={voice} onChange={(value) => onConfigChange("grokTtsVoice", value)} /> : miniMax ? (
                    officialMiniMax ? (
                        <MiniMaxTtsVoiceSelect config={config} model={model} value={voice} onChange={(value) => onConfigChange("miniMaxTtsVoice", value)} />
                    ) : (
                        <Select className="w-full" value={voice} options={miniMaxTtsVoiceOptions} showSearch optionFilterProp="label" styles={{ popup: { root: { zIndex: 1300 } } }} getPopupContainer={(trigger) => trigger.closest<HTMLElement>(".canvas-image-settings-popover") || document.body} onChange={(value) => onConfigChange("miniMaxTtsVoice", value)} />
                    )
                ) : (
                    <div className="grid grid-cols-3 gap-2.5">
                        {voiceOptions.map((item) => (
                            <OptionPill key={item.value} selected={voice === item.value} theme={theme} onClick={() => onConfigChange(voiceKey, item.value)}>
                                {item.label}
                            </OptionPill>
                        ))}
                    </div>
                )}
            </SettingGroup>
            {grok || ucloud ? (
                <SettingGroup title="语言" color={theme.node.muted}>
                    <Select className="w-full" value={ucloud ? normalizeUCloudTtsLanguage(config.ucloudTtsLanguage, model) : normalizeGrokTtsLanguage(config.grokTtsLanguage)} options={ucloud ? ucloudTtsLanguageOptions(model) : grokTtsLanguageOptions} showSearch optionFilterProp="label" styles={{ popup: { root: { zIndex: 1300 } } }} getPopupContainer={(trigger) => trigger.closest<HTMLElement>(".canvas-image-settings-popover") || document.body} onChange={(value) => onConfigChange(ucloud ? "ucloudTtsLanguage" : "grokTtsLanguage", value)} />
                </SettingGroup>
            ) : null}
            {!ucloud ? (
                <SettingGroup title="格式" color={theme.node.muted}>
                    <div className="grid grid-cols-3 gap-2.5">
                        {formatOptions.map((item) => (
                            <OptionPill key={item.value} selected={format === item.value} theme={theme} onClick={() => onConfigChange(formatKey, item.value)}>
                                {item.label}
                            </OptionPill>
                        ))}
                    </div>
                </SettingGroup>
            ) : null}
            <SettingGroup title="语速" color={theme.node.muted}>
                <div className="grid grid-cols-4 gap-2.5">
                    {speedOptions.map((value) => (
                        <OptionPill key={value} selected={speed === value} theme={theme} onClick={() => onConfigChange(speedKey, value)}>
                            {audioSpeedLabel(value)}
                        </OptionPill>
                    ))}
                </div>
                <input
                    type="number"
                    min={glm || miniMax || ucloud ? 0.5 : grok ? 0.7 : 0.25}
                    max={glm || miniMax || ucloud ? 2 : grok ? 1.5 : 4}
                    step={0.05}
                    className="h-9 w-full rounded-full border bg-transparent px-3 text-center text-sm outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                    style={{ borderColor: theme.node.stroke, color: theme.node.text, WebkitTextFillColor: theme.node.text }}
                    value={(glm ? config.glmTtsSpeed : miniMax ? config.miniMaxTtsSpeed : grok ? config.grokTtsSpeed : ucloud ? config.ucloudTtsSpeed : config.audioSpeed) || "1"}
                    onChange={(event) => onConfigChange(speedKey, event.target.value)}
                    onBlur={(event) => onConfigChange(speedKey, glm || ucloud ? normalizeGlmTtsSpeed(event.target.value) : miniMax ? normalizeMiniMaxTtsSpeed(event.target.value) : grok ? normalizeGrokTtsSpeed(event.target.value) : normalizeAudioSpeedValue(event.target.value))}
                    onMouseDown={(event) => event.stopPropagation()}
                />
            </SettingGroup>
            {!glm && !grok && !miniMax ? (
                <SettingGroup title={ucloud ? "情绪描述" : "声音指令"} color={theme.node.muted}>
                    <textarea
                        value={config.audioInstructions || ""}
                        placeholder={ucloud ? "例如：开心、语气温柔（留空自动匹配情绪）" : "例如：自然、温暖、适合旁白。"}
                        className="thin-scrollbar h-20 w-full resize-none rounded-xl border bg-transparent px-3 py-2 text-sm leading-5 outline-none"
                        style={{ borderColor: theme.node.stroke, color: theme.node.text }}
                        onChange={(event) => onConfigChange("audioInstructions", event.target.value)}
                        onMouseDown={(event) => event.stopPropagation()}
                    />
                </SettingGroup>
            ) : null}
        </>
    );
}

function OptionPill({ selected, theme, onClick, children }: { selected: boolean; theme: CanvasTheme; onClick: () => void; children: ReactNode }) {
    return (
        <button type="button" className="h-9 cursor-pointer rounded-full border px-2 text-sm transition hover:opacity-80" style={{ background: "transparent", borderColor: selected ? theme.node.text : theme.node.stroke, color: theme.node.text }} onMouseDown={(event) => event.stopPropagation()} onClick={onClick}>
            {children}
        </button>
    );
}

function SettingGroup({ title, color, children }: { title: string; color: string; children: ReactNode }) {
    return (
        <div className="space-y-2.5">
            <div className="text-xs font-medium" style={{ color }}>
                {title}
            </div>
            {children}
        </div>
    );
}
