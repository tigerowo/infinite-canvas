"use client";

import { useQuery } from "@tanstack/react-query";
import { App, Button, Form, Input, Modal, Space, Switch, Tag } from "antd";
import { Copy, ExternalLink, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";

import { useCopyText } from "@/hooks/use-copy-text";
import { ALL_PROMPTS_OPTION, fetchPromptCategories, promptFieldMapAIPrompt } from "@/services/api/prompts";
import { useLocalPromptSourceStore, type LocalPromptSource } from "@/stores/use-local-prompt-source-store";

type FormValues = Partial<LocalPromptSource> & { fieldMapJson?: string };

export function PromptSourcesConfigPane() {
    const { message } = App.useApp();
    const copyText = useCopyText();
    const { hiddenBuiltIn, customSources, cachedItems, errors, toggleBuiltIn, saveCustomSource, removeCustomSource, toggleCustomSource, refreshCustomSource } = useLocalPromptSourceStore();
    const [editing, setEditing] = useState<Partial<LocalPromptSource> | null>(null);
    const [refreshingId, setRefreshingId] = useState("");
    const [refreshingAll, setRefreshingAll] = useState(false);
    const [form] = Form.useForm<FormValues>();

    const builtInQuery = useQuery({
        queryKey: ["local-prompt-builtin-categories"],
        queryFn: fetchPromptCategories,
    });

    useEffect(() => {
        if (!editing) return;
        form.resetFields();
        form.setFieldsValue({ ...editing, fieldMapJson: editing.fieldMap && Object.keys(editing.fieldMap).length ? JSON.stringify(editing.fieldMap, null, 2) : "" });
    }, [editing, form]);

    const handleRefresh = async (source: LocalPromptSource) => {
        setRefreshingId(source.id);
        try {
            const count = await refreshCustomSource(source);
            message.success(`「${source.name}」已更新 ${count} 条`);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "拉取失败");
        } finally {
            setRefreshingId("");
        }
    };

    const handleRefreshAll = async () => {
        const enabled = customSources.filter((item) => item.enabled);
        if (!enabled.length) return;
        setRefreshingAll(true);
        try {
            const settled = await Promise.allSettled(enabled.map((source) => refreshCustomSource(source)));
            const ok = settled.filter((r) => r.status === "fulfilled");
            const total = ok.reduce((sum, r) => sum + (r.status === "fulfilled" ? r.value : 0), 0);
            if (ok.length < settled.length) message.warning(`拉取完成：${ok.length} 个成功（共 ${total} 条），${settled.length - ok.length} 个失败`);
            else message.success(`已拉取 ${ok.length} 个来源，共 ${total} 条`);
        } finally {
            setRefreshingAll(false);
        }
    };

    const handleSave = async () => {
        let values: FormValues;
        try {
            values = await form.validateFields();
        } catch {
            return;
        }
        const name = (values.name || "").trim();
        if (name === ALL_PROMPTS_OPTION || name.toLowerCase() === "all") return void message.error("名称不能为「全部」或「all」");
        if ((builtInQuery.data || []).some((item) => item.category === name || item.name === name)) return void message.error("名称不能与默认提示词源重名");
        if (customSources.some((item) => item.name === name && item.id !== editing?.id)) return void message.error("已存在同名本地来源");
        let fieldMap: Record<string, string> | undefined;
        if (values.fieldMapJson?.trim()) {
            try {
                const parsed = JSON.parse(values.fieldMapJson);
                if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
                fieldMap = Object.fromEntries(Object.entries(parsed).filter(([, v]) => typeof v === "string" && v.trim()).map(([k, v]) => [k, String(v).trim()]));
            } catch {
                return void message.error("字段映射必须是合法 JSON 对象");
            }
        }
        const saved = saveCustomSource({ ...editing, ...values, name, fieldMap });
        setEditing(null);
        if (saved.enabled) await handleRefresh(saved);
    };

    return (
        <div className="space-y-5">
            <div>
                <h3 className="m-0 text-base font-semibold">默认提示词源</h3>
                <p className="m-0 mt-1 text-xs text-stone-500 dark:text-stone-400">仅未登录时生效，用于控制提示词库是否显示以下来源；登录后统一显示服务端配置，此处开关不生效。</p>
                <div className="mt-3 space-y-2">
                    {(builtInQuery.data || []).map((item) => (
                        <div key={item.category} className="flex items-center gap-3 rounded-xl border border-stone-200 px-3.5 py-2.5 dark:border-stone-800 dark:bg-white/[0.02]">
                            <Switch size="small" checked={!hiddenBuiltIn.includes(item.category)} onChange={(checked) => toggleBuiltIn(item.category, checked)} />
                            <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                    <span className="truncate text-sm font-medium">{item.name || item.category}</span>
                                    <Tag className="!m-0">{item.builtIn ? "内置" : "自定义"}</Tag>
                                    {!item.remote ? <Tag className="!m-0">手工</Tag> : null}
                                </div>
                                {item.githubUrl || item.description ? (
                                    <div className="mt-0.5 truncate text-xs text-stone-500 dark:text-stone-400">
                                        {item.githubUrl ? (
                                            <a href={item.githubUrl} target="_blank" rel="noreferrer" className="text-inherit hover:underline">{item.githubUrl}</a>
                                        ) : item.description}
                                    </div>
                                ) : null}
                            </div>
                            {item.githubUrl ? <Button size="small" type="text" icon={<ExternalLink className="size-3.5" />} href={item.githubUrl} target="_blank" rel="noreferrer" /> : null}
                        </div>
                    ))}
                </div>
            </div>

            <div>
                <div className="flex items-center justify-between gap-2">
                    <div>
                        <h3 className="m-0 text-base font-semibold">自定义 JSON 提示词源（仅本地）</h3>
                        <p className="m-0 mt-1 text-xs text-stone-500 dark:text-stone-400">仅未登录时生效，浏览器直接拉取并缓存到本机，目标地址需支持 CORS（如 raw.githubusercontent.com）。</p>
                    </div>
                    <Space size={8}>
                        <Button size="small" icon={<RefreshCw className="size-3.5" />} disabled={!customSources.some((s) => s.enabled)} loading={refreshingAll} onClick={() => void handleRefreshAll()}>
                            全部拉取
                        </Button>
                        <Button size="small" type="primary" icon={<Plus className="size-3.5" />} onClick={() => setEditing({ enabled: true })}>
                            新增来源
                        </Button>
                    </Space>
                </div>
                <div className="mt-3 space-y-2">
                    {customSources.map((source) => (
                        <div key={source.id} className="flex flex-wrap items-center gap-3 rounded-xl border border-stone-200 px-3.5 py-2.5 dark:border-stone-800 dark:bg-white/[0.02]">
                            <Switch
                                size="small"
                                checked={source.enabled}
                                onChange={(checked) => {
                                    toggleCustomSource(source.id, checked);
                                    if (checked && !cachedItems[source.id]?.length) void handleRefresh({ ...source, enabled: true });
                                }}
                            />
                            <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                    <span className="truncate text-sm font-medium">{source.name}</span>
                                    <Tag color="blue" className="!m-0">自定义</Tag>
                                    <Tag className="!m-0">{cachedItems[source.id]?.length ?? 0} 条</Tag>
                                    {errors[source.id] ? <Tag color="error" className="!m-0" title={errors[source.id]}>失败</Tag> : null}
                                </div>
                                <div className="mt-0.5 truncate text-xs text-stone-500 dark:text-stone-400">{source.homepage || source.sourceUrl}</div>
                            </div>
                            <Space size={4} className="ml-auto">
                                <Button size="small" icon={<RefreshCw className="size-3.5" />} loading={refreshingId === source.id || (refreshingAll && source.enabled)} onClick={() => void handleRefresh(source)}>拉取</Button>
                                <Button size="small" icon={<Pencil className="size-3.5" />} onClick={() => setEditing(source)}>编辑</Button>
                                <Button size="small" danger icon={<Trash2 className="size-3.5" />} onClick={() => { removeCustomSource(source.id); message.success("已删除本地来源"); }}>删除</Button>
                            </Space>
                        </div>
                    ))}
                </div>
            </div>

            <Modal title={editing?.id ? "编辑本地提示词源" : "新增本地提示词源"} open={Boolean(editing)} width={560} onCancel={() => setEditing(null)} onOk={() => void handleSave()} okText={editing?.enabled === false ? "保存" : "保存并拉取"} cancelText="取消" destroyOnHidden>
                <Form form={form} layout="vertical" requiredMark={false}>
                    <Form.Item name="name" label="名称" rules={[{ required: true, message: "请输入来源名称" }]}>
                        <Input placeholder="例如：我的提示词库" />
                    </Form.Item>
                    <Form.Item name="sourceUrl" label="JSON 地址" rules={[{ required: true, message: "请输入 JSON 地址" }]}>
                        <Input placeholder="https://raw.githubusercontent.com/.../prompts.json" />
                    </Form.Item>
                    <Form.Item name="homepage" label="主页 / 仓库链接（可选）">
                        <Input placeholder="https://github.com/..." />
                    </Form.Item>
                    <Form.Item
                        name="fieldMapJson"
                        className="[&_.ant-form-item-label>label]:w-full"
                        label={
                            <div className="flex w-full items-center justify-between gap-2">
                                <span>字段映射 JSON（可选，标准 JSON 留空即可）</span>
                                <Button
                                    size="small"
                                    icon={<Copy className="size-3" />}
                                    onClick={(e) => {
                                        e.preventDefault();
                                        copyText(promptFieldMapAIPrompt(form.getFieldValue("sourceUrl")), "配置说明已复制，请到你的 AI 里粘贴");
                                    }}
                                >
                                    复制给 AI
                                </Button>
                            </div>
                        }
                    >
                        <Input.TextArea rows={3} placeholder='{"listPath":"data.items","title":"name","prompt":"content","coverUrl":"image","tags":"tags"}' />
                    </Form.Item>
                </Form>
            </Modal>
        </div>
    );
}
