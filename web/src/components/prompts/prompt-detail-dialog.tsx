"use client";

import { Copy, FolderPlus } from "lucide-react";
import { Button, Image, Modal, Space, Tag } from "antd";

import { formatPromptDate, type Prompt } from "@/services/api/prompts";

export function PromptDetailDialog({ prompt, onClose, onCopy, onSaveAsset }: { prompt: Prompt | null; onClose: () => void; onCopy: (prompt: string) => void; onSaveAsset?: (prompt: Prompt) => void }) {
    const preview = prompt?.preview.replace(/!\[[^\]]*]\([^)]+\)/g, "").trim() || "";
    return (
        <>
            <Modal title={prompt?.title} open={Boolean(prompt)} onCancel={onClose} footer={null} width={960} centered>
                {prompt ? (
                    <div className="mt-4 grid gap-5 md:h-[min(72vh,660px)] md:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
                        <div className="flex min-h-0 flex-col gap-3">
                            <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-lg bg-stone-100/70 dark:bg-stone-900/60">
                                <Image
                                    src={prompt.coverUrl}
                                    alt={prompt.title}
                                    className="max-h-[50vh] max-w-full rounded-lg object-contain md:max-h-full"
                                    styles={{
                                        root: { display: "flex", width: "100%", height: "100%", alignItems: "center", justifyContent: "center" },
                                        image: { width: "auto", height: "auto" },
                                    }}
                                />
                            </div>
                            {preview ? <pre className="thin-scrollbar max-h-40 shrink-0 overflow-auto whitespace-pre-wrap rounded-lg bg-stone-100 p-3 text-xs leading-5 text-stone-600 dark:bg-stone-900 dark:text-stone-300">{preview}</pre> : null}
                        </div>
                        <div className="flex min-h-0 min-w-0 flex-col gap-3">
                            {prompt.tags.length > 0 ? (
                                <div className="flex shrink-0 flex-wrap gap-1.5">
                                    {prompt.tags.map((tag) => (
                                        <Tag key={tag} className="m-0">
                                            {tag}
                                        </Tag>
                                    ))}
                                </div>
                            ) : null}
                            <div className="thin-scrollbar max-h-[40vh] min-h-0 overflow-y-auto rounded-lg border border-stone-200 bg-stone-50/70 p-4 md:max-h-none md:flex-1 dark:border-stone-800 dark:bg-stone-900/60">
                                <p className="m-0 whitespace-pre-wrap text-sm leading-7 text-stone-800 dark:text-stone-200">{prompt.prompt}</p>
                            </div>
                            <div className="shrink-0 space-y-3 pt-1">
                                <div className="text-xs text-stone-500 dark:text-stone-400">
                                    创建：{formatPromptDate(prompt.createdAt)} · 更新：{formatPromptDate(prompt.updatedAt)}
                                </div>
                                <Space wrap>
                                    <Button type="primary" icon={<Copy className="size-4" />} onClick={() => onCopy(prompt.prompt)}>
                                        复制提示词
                                    </Button>
                                    {onSaveAsset ? (
                                        <Button icon={<FolderPlus className="size-4" />} onClick={() => onSaveAsset(prompt)}>
                                            加入我的素材
                                        </Button>
                                    ) : null}
                                </Space>
                            </div>
                        </div>
                    </div>
                ) : null}
            </Modal>
        </>
    );
}
