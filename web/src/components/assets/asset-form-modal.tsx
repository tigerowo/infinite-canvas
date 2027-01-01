"use client";

import { ChevronDown, Upload } from "lucide-react";
import { nanoid } from "nanoid";
import { useLayoutEffect, useRef, useState } from "react";
import { App, AutoComplete, Button, Form, Input, Modal, Select, Space, Tag, Typography } from "antd";

import { formatBytes, readFileAsDataUrl } from "@/lib/image-utils";
import { uploadAssetMediaFile } from "@/services/file-storage";
import { autoSyncImage, uploadImage } from "@/services/image-storage";
import { useAssetStore, type Asset, type AssetKind, type AudioAsset, type ImageAsset, type VideoAsset } from "@/stores/use-asset-store";

type AssetFormValues = {
    kind: AssetKind;
    title: string;
    coverUrl: string;
    tags: string[];
    category?: string;
    source?: string;
    content?: string;
};

type ImageDraft = ImageAsset["data"] | null;
type MediaDraft = VideoAsset["data"] | AudioAsset["data"] | null;

type AssetFormModalProps = {
    open: boolean;
    asset?: Asset | null;
    onClose: () => void;
};

export function AssetFormModal({ open, asset = null, onClose }: AssetFormModalProps) {
    const { message } = App.useApp();
    const [form] = Form.useForm<AssetFormValues>();
    const coverInputRef = useRef<HTMLInputElement>(null);
    const imageInputRef = useRef<HTMLInputElement>(null);
    const mediaInputRef = useRef<HTMLInputElement>(null);
    const assets = useAssetStore((state) => state.assets);
    const addAsset = useAssetStore((state) => state.addAsset);
    const updateAsset = useAssetStore((state) => state.updateAsset);
    const [formKind, setFormKind] = useState<AssetKind>("text");
    const [imageDraft, setImageDraft] = useState<ImageDraft>(null);
    const [mediaDraft, setMediaDraft] = useState<MediaDraft>(null);
    const [busy, setBusy] = useState(false);
    const busyRef = useRef(false);
    const opTokenRef = useRef(0);
    const coverUrl = Form.useWatch("coverUrl", form) || "";
    const title = Form.useWatch("title", form) || "";
    const tags = Form.useWatch("tags", form) || [];
    const content = Form.useWatch("content", form) || "";
    const matchImage = (v: string) => (imageDraft && v === imageDraft.dataUrl ? imageDraft : asset?.kind === "image" && v === asset.data.dataUrl ? asset.data : null);
    const matchMedia = (v: string, kind: AssetKind) => (mediaDraft && v === mediaDraft.url ? mediaDraft : (asset?.kind === "video" || asset?.kind === "audio") && asset.kind === kind && v === asset.data.url ? asset.data : null);
    const runBusy = async (task: (isCurrent: () => boolean) => Promise<void>, fallbackError: string) => {
        if (busyRef.current) return;
        const token = ++opTokenRef.current;
        const isCurrent = () => token === opTokenRef.current;
        busyRef.current = true;
        setBusy(true);
        try { await task(isCurrent); }
        catch (error) { if (isCurrent() && !(error && typeof error === "object" && "errorFields" in error)) message.error(error instanceof Error ? error.message : fallbackError); }
        finally { if (isCurrent()) { busyRef.current = false; setBusy(false); } }
    };

    useLayoutEffect(() => {
        opTokenRef.current += 1;
        busyRef.current = false;
        setBusy(false);
        if (!open) return;
        setFormKind(asset?.kind || "text");
        setImageDraft(asset?.kind === "image" ? asset.data : null);
        setMediaDraft(asset?.kind === "video" || asset?.kind === "audio" ? asset.data : null);
        form.setFieldsValue(asset ? {
            kind: asset.kind,
            title: asset.title,
            coverUrl: asset.kind === "image" && !asset.coverStorageKey && asset.coverUrl === asset.data.dataUrl ? "" : asset.coverUrl,
            tags: asset.tags || [],
            category: asset.category,
            source: asset.source,
            content: asset.kind === "text" ? asset.data.content : asset.kind === "image" ? asset.data.dataUrl : asset.data.url,
        } : { kind: "text", title: "", coverUrl: "", tags: [], category: "", source: "手动添加", content: "" });
    }, [asset, form, open]);

    const saveAsset = () => runBusy(async (isCurrent) => {
        const values = await form.validateFields();
        const content = values.content?.trim() || "";
        const matchedImageDraft = matchImage(content);
        const matchedMediaDraft = matchMedia(content, values.kind);
        if (values.kind !== "text" && !content && !(values.kind === "image" ? matchedImageDraft : matchedMediaDraft)) {
            const label = { image: "图片", video: "视频", audio: "音频" }[values.kind];
            message.error(`请选择${label}文件或填写${label} URL`);
            return;
        }
        const url = values.coverUrl?.trim() || "";
        const cover = /^data:[^,]+;base64,/i.test(url) ? await autoSyncImage(url, nanoid()).catch(() => null) : undefined;
        if (!isCurrent()) return;
        if (cover === null) { message.error("封面保存失败，请重试"); return; }
        const base = {
            title: values.title.trim(),
            coverUrl: cover?.url || url,
            coverStorageKey: cover?.storageKey || (url && url === asset?.coverUrl ? asset?.coverStorageKey : undefined),
            tags: values.tags || [],
            category: values.category?.trim(),
            source: values.source?.trim(),
            metadata: asset?.metadata || { source: "manual" },
        };

        if (values.kind === "text") {
            const nextAsset = { ...base, kind: "text" as const, data: { content } };
            asset ? updateAsset(asset.id, nextAsset) : addAsset(nextAsset);
        } else if (values.kind === "image") {
            let data = matchedImageDraft || { dataUrl: content, width: 0, height: 0, bytes: 0, mimeType: "image/*" };
            if (!matchedImageDraft) {
                try {
                    const blob = await (await fetch(content)).blob();
                    const bitmap = await createImageBitmap(blob);
                    data = { dataUrl: content, width: bitmap.width, height: bitmap.height, bytes: blob.size, mimeType: blob.type || "image/*" };
                    bitmap.close();
                } catch {}
            }
            if (!isCurrent()) return;
            const nextAsset = { ...base, coverUrl: base.coverUrl || data.dataUrl, kind: "image" as const, data };
            asset ? updateAsset(asset.id, nextAsset) : addAsset(nextAsset);
        } else if (values.kind === "video") {
            const data = (matchedMediaDraft as VideoAsset["data"] | null) || { url: content, width: 0, height: 0, bytes: 0, mimeType: "video/mp4" };
            const nextAsset = { ...base, kind: "video" as const, data };
            asset ? updateAsset(asset.id, nextAsset) : addAsset(nextAsset);
        } else {
            const data = (matchedMediaDraft as AudioAsset["data"] | null) || { url: content, mimeType: "audio/mpeg" };
            const nextAsset = { ...base, kind: "audio" as const, data };
            asset ? updateAsset(asset.id, nextAsset) : addAsset(nextAsset);
        }

        message.success(asset ? "素材已更新" : "素材已保存");
        onClose();
    }, "素材保存失败");

    const readCoverFile = (file?: File) => !file ? undefined : runBusy(async (isCurrent) => {
        const dataUrl = await readFileAsDataUrl(file);
        if (isCurrent()) form.setFieldValue("coverUrl", dataUrl);
    }, "封面读取失败");

    const readImageFile = (file?: File) => !file || !file.type.startsWith("image/") ? undefined : runBusy(async (isCurrent) => {
        const image = await uploadImage(file);
        if (!isCurrent()) return;
        const draft = { dataUrl: image.url, storageKey: image.storageKey, width: image.width, height: image.height, bytes: image.bytes, mimeType: image.mimeType };
        setImageDraft(draft);
        form.setFieldValue("content", draft.dataUrl);
        if (!form.getFieldValue("title")) form.setFieldValue("title", file.name);
    }, "图片上传失败");

    const readMediaFile = (file?: File) => !file || (formKind === "video" && !file.type.startsWith("video/")) || (formKind === "audio" && !file.type.startsWith("audio/") && !/\.(mp3|wav)$/i.test(file.name)) ? undefined : runBusy(async (isCurrent) => {
        const media = await uploadAssetMediaFile(file, formKind === "audio" ? "asset-audio" : "asset-video");
        if (!isCurrent()) return;
        const draft = formKind === "audio" ? { url: media.url, storageKey: media.storageKey, bytes: media.bytes, mimeType: media.mimeType } : { url: media.url, storageKey: media.storageKey, width: media.width || 0, height: media.height || 0, bytes: media.bytes, mimeType: media.mimeType };
        setMediaDraft(draft);
        form.setFieldValue("content", media.url);
        if (!form.getFieldValue("title")) form.setFieldValue("title", file.name);
    }, "媒体上传失败");

    const displayedImageDraft = formKind === "image" ? matchImage(content.trim()) : null;
    const displayedMediaDraft = formKind === "video" || formKind === "audio" ? matchMedia(content.trim(), formKind) : null;

    return (
            <Modal title={asset ? "编辑素材" : "新增素材"} open={open} width={980} onCancel={onClose} onOk={() => void saveAsset()} okText="保存" cancelText="取消" okButtonProps={{ loading: busy }} destroyOnHidden>
                <div className="grid gap-6 pt-1 lg:grid-cols-[minmax(0,1fr)_320px]">
                    <Form form={form} disabled={busy} layout="vertical" requiredMark={false} initialValues={{ kind: "text", tags: [] }}>
                        <Form.Item name="kind" label="类型">
                            <Select
                                disabled={false}
                                options={[
                                    { label: "文本", value: "text" },
                                    { label: "图片", value: "image" },
                                    { label: "视频", value: "video" },
                                    { label: "音频", value: "audio" },
                                ]}
                                onChange={(value) => {
                                    opTokenRef.current += 1;
                                    busyRef.current = false;
                                    setBusy(false);
                                    setFormKind(value);
                                    setImageDraft(null);
                                    setMediaDraft(null);
                                    form.setFieldValue("content", "");
                                }}
                            />
                        </Form.Item>
                        <Form.Item name="title" label="标题" rules={[{ required: true, message: "请输入标题" }]}>
                            <Input size="large" placeholder="给素材起一个容易检索的名字" />
                        </Form.Item>
                        <Form.Item label="封面 URL">
                            <Space.Compact className="w-full">
                                <Form.Item name="coverUrl" noStyle>
                                    <Input placeholder="可粘贴图片 URL，也可以上传本地封面" />
                                </Form.Item>
                                <Button icon={<Upload className="size-3.5" />} onClick={() => coverInputRef.current?.click()}>
                                    上传
                                </Button>
                            </Space.Compact>
                        </Form.Item>
                        <Form.Item name="tags" label="标签">
                            <Select mode="tags" tokenSeparators={[",", "，"]} placeholder="输入标签后回车" />
                        </Form.Item>
                        <div className="grid gap-4 sm:grid-cols-2">
                            <Form.Item name="category" label="分类">
                                <AutoComplete allowClear suffixIcon={<ChevronDown className="size-3.5" />} options={Array.from(new Set(assets.flatMap((item) => item.category ? [item.category] : []))).map((value) => ({ value }))} placeholder="选择或输入分类" />
                            </Form.Item>
                            <Form.Item name="source" label="来源">
                                <Input placeholder="手动添加 / 画布 / 素材库" />
                            </Form.Item>
                        </div>
                        {formKind === "text" ? (
                            <Form.Item name="content" label="文本内容" rules={[{ required: true, message: "请输入文本内容" }]}>
                                <Input.TextArea rows={8} placeholder="保存提示词、说明文案、参考描述等文本素材" />
                            </Form.Item>
                        ) : (
                            <Form.Item label={formKind === "image" ? "图片内容" : formKind === "video" ? "视频内容" : "音频内容"} required>
                                <div className="rounded-lg border border-dashed border-stone-300 p-4 dark:border-stone-700">
                                    <Space.Compact className="w-full">
                                        <Form.Item name="content" noStyle>
                                            <Input placeholder={formKind === "image" ? "填写图片 URL，或选择本地图片文件" : formKind === "video" ? "填写视频 URL，或选择本地视频文件" : "填写音频 URL，或选择本地音频文件"} />
                                        </Form.Item>
                                        <Button icon={<Upload className="size-4" />} onClick={() => (formKind === "image" ? imageInputRef.current?.click() : mediaInputRef.current?.click())}>
                                            上传
                                        </Button>
                                    </Space.Compact>
                                    <div className="mt-2">
                                        {displayedImageDraft ? (
                                            <Typography.Text type="secondary" className="text-xs">
                                                {displayedImageDraft.width}x{displayedImageDraft.height} · {formatBytes(displayedImageDraft.bytes)}
                                            </Typography.Text>
                                        ) : displayedMediaDraft ? (
                                            <Typography.Text type="secondary" className="text-xs">
                                                {"width" in displayedMediaDraft ? `${displayedMediaDraft.width}x${displayedMediaDraft.height} · ` : ""}{typeof displayedMediaDraft.bytes === "number" ? formatBytes(displayedMediaDraft.bytes) : ""} · {displayedMediaDraft.mimeType}
                                            </Typography.Text>
                                        ) : (
                                            <Typography.Text type="secondary" className="text-xs">
                                                未选择文件
                                            </Typography.Text>
                                        )}
                                    </div>
                                </div>
                            </Form.Item>
                        )}
                    </Form>
                    <div className="rounded-xl border border-stone-200 bg-stone-50 p-4 dark:border-stone-800 dark:bg-stone-950">
                        <Typography.Text strong>预览</Typography.Text>
                        <div className="mt-3 overflow-hidden rounded-lg border border-stone-200 bg-background dark:border-stone-800">
                            {coverUrl.trim() || (formKind === "image" && content.trim()) ? (
                                <img src={coverUrl.trim() || content.trim()} alt="" className="aspect-[4/3] w-full object-cover" />
                            ) : formKind === "video" && content.trim() ? (
                                <video src={content.trim()} className="aspect-[4/3] w-full bg-black object-contain" controls />
                            ) : formKind === "audio" && content.trim() ? (
                                <div className="flex aspect-[4/3] items-center justify-center bg-stone-100 p-5 dark:bg-stone-900"><audio src={content.trim()} controls className="w-full" /></div>
                            ) : (
                                <div className="flex aspect-[4/3] items-center justify-center bg-stone-100 p-5 text-center text-sm text-stone-500 dark:bg-stone-900">{content || "暂无封面"}</div>
                            )}
                            <div className="p-4">
                                <Typography.Text strong ellipsis className="block">
                                    {title || "未命名素材"}
                                </Typography.Text>
                                <div className="mt-2 flex flex-wrap gap-1.5">
                                    {tags.length ? (
                                        tags.map((tag) => (
                                            <Tag key={tag} className="m-0">
                                                {tag}
                                            </Tag>
                                        ))
                                    ) : (
                                        <Tag className="m-0">未打标签</Tag>
                                    )}
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
                <input
                    ref={coverInputRef}
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={(event) => {
                        void readCoverFile(event.target.files?.[0]);
                        event.target.value = "";
                    }}
                />
                <input
                    ref={imageInputRef}
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={(event) => {
                        void readImageFile(event.target.files?.[0]);
                        event.target.value = "";
                    }}
                />
                <input
                    ref={mediaInputRef}
                    type="file"
                    accept={formKind === "audio" ? "audio/mpeg,audio/wav,audio/x-wav,.mp3,.wav" : "video/*"}
                    className="hidden"
                    onChange={(event) => {
                        void readMediaFile(event.target.files?.[0]);
                        event.target.value = "";
                    }}
                />
            </Modal>

    );
}
