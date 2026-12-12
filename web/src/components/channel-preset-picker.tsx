"use client";

import { Check, ExternalLink } from "lucide-react";
import { useState } from "react";

import { isWorkflowProtocol, presetChannelCards, protocolFilterOptions, protocolHostLabel, type ModelChannelProtocol, type PresetChannelCard, type ProtocolFilterKey } from "@/lib/model-channel";

export function ChannelPresetPicker({
    protocol,
    baseUrl = "",
    onSelect,
}: {
    protocol?: ModelChannelProtocol;
    baseUrl?: string;
    onSelect: (preset: PresetChannelCard) => void;
}) {
    const [protocolFilter, setProtocolFilter] = useState<ProtocolFilterKey>("all");
    const filteredPresets = protocolFilter === "all" ? presetChannelCards : presetChannelCards.filter((preset) => preset.category === protocolFilter);
    const normalizedBaseUrl = baseUrl.trim().replace(/\/+$/, "");

    return (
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
                    const matched = protocol === preset.protocol && (!preset.baseUrl || normalizedBaseUrl === preset.baseUrl);
                    const workflow = isWorkflowProtocol(preset.protocol);
                    return (
                        <div
                            key={preset.id}
                            role="button"
                            tabIndex={0}
                            onClick={() => onSelect(preset)}
                            onKeyDown={(event) => {
                                if (event.key === "Enter" || event.key === " ") {
                                    event.preventDefault();
                                    onSelect(preset);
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
    );
}
