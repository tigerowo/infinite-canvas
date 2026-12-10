"use client";

import { CopyOutlined, DeleteOutlined, EditOutlined, ExportOutlined, EyeOutlined, PlusOutlined, ReloadOutlined, SearchOutlined, SyncOutlined } from "@ant-design/icons";
import { ProTable, type ProColumns } from "@ant-design/pro-components";
import { App, Button, Card, Col, Flex, Form, Image, Input, Modal, Popconfirm, Row, Select, Space, Switch, Table, Tag, Tooltip, Typography } from "antd";
import { useEffect, useState } from "react";

import { useCopyText } from "@/hooks/use-copy-text";
import type { AdminPromptCategory } from "@/services/api/admin";
import { promptFieldMapAIPrompt, type Prompt } from "@/services/api/prompts";
import { useAdminPrompts } from "./use-admin-prompts";

export default function AdminPromptsPage() {
    const {
        categories,
        prompts,
        tags,
        keyword,
        category,
        tag,
        page,
        pageSize,
        total,
        isLoading,
        isSyncing,
        isMutatingCategory,
        searchPrompts,
        changeCategory,
        changeTag,
        changePage,
        changePageSize,
        resetFilters,
        refreshPrompts,
        syncCategory,
        syncAllCategories,
        saveCategory,
        deleteCategory,
        savePrompt: saveAdminPrompt,
        deletePrompt,
        deletePrompts,
    } = useAdminPrompts();
    const { message } = App.useApp();
    const copyText = useCopyText();
    const [form] = Form.useForm<Partial<Prompt> & { tagText?: string }>();
    const [categoryForm] = Form.useForm<Partial<AdminPromptCategory> & { fieldMapJson?: string }>();
    const [keywordText, setKeywordText] = useState(keyword);
    const [editingPrompt, setEditingPrompt] = useState<Partial<Prompt> | null>(null);
    const [detailPrompt, setDetailPrompt] = useState<Prompt | null>(null);
    const [deletingPrompt, setDeletingPrompt] = useState<Prompt | null>(null);
    const [selectedPromptIds, setSelectedPromptIds] = useState<string[]>([]);
    const [isBatchDeleteOpen, setIsBatchDeleteOpen] = useState(false);
    const [isSyncOpen, setIsSyncOpen] = useState(false);
    const [editingCategory, setEditingCategory] = useState<(Partial<AdminPromptCategory> & { isNew?: boolean }) | null>(null);
    const isCategoryRemote = Form.useWatch("remote", categoryForm) ?? Boolean(editingCategory?.remote);
    const defaultCategory = categories[0]?.category || "";
    const categoryName = (category: string) => categories.find((item) => item.category === category)?.name || category;
    const categoryOptions = [{ label: "全部分类", value: "" }, ...categories.map((item) => ({ label: item.name, value: item.category }))];
    const tagOptions = tags.map((item) => ({ label: item, value: item }));

    useEffect(() => {
        if (editingPrompt) form.setFieldsValue({ ...editingPrompt, tagText: editingPrompt.tags?.join(", ") || "" });
    }, [editingPrompt, form]);

    useEffect(() => {
        if (!editingCategory) return;
        categoryForm.resetFields();
        categoryForm.setFieldsValue({ ...editingCategory, fieldMapJson: editingCategory.fieldMap && Object.keys(editingCategory.fieldMap).length ? JSON.stringify(editingCategory.fieldMap, null, 2) : "" });
    }, [editingCategory, categoryForm]);

    useEffect(() => setKeywordText(keyword), [keyword]);

    const savePrompt = async () => {
        const value = await form.validateFields();
        await saveAdminPrompt({
            ...editingPrompt,
            ...value,
            category: value.category || defaultCategory,
            tags: (value.tagText || "")
                .split(",")
                .map((item) => item.trim())
                .filter(Boolean),
        });
        setEditingPrompt(null);
    };

    const handleSaveCategory = async () => {
        try {
            const values = await categoryForm.validateFields();
            const remote = Boolean(values.remote);
            let fieldMap: Record<string, string> | undefined;
            if (remote && values.fieldMapJson?.trim()) {
                try {
                    const parsed = JSON.parse(values.fieldMapJson);
                    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
                    fieldMap = Object.fromEntries(Object.entries(parsed).filter(([, v]) => typeof v === "string" && v.trim()).map(([k, v]) => [k, String(v).trim()]));
                } catch {
                    message.error("字段映射必须是合法 JSON 对象");
                    return;
                }
            }
            await saveCategory({ ...editingCategory, ...values, remote, sourceUrl: remote ? values.sourceUrl : "", githubUrl: remote ? values.githubUrl : "", fieldMap: remote ? fieldMap : undefined, enabled: editingCategory?.enabled ?? true, isNew: Boolean(editingCategory?.isNew) });
            setEditingCategory(null);
        } catch {}
    };

    const batchDeletePrompts = async () => {
        await deletePrompts(selectedPromptIds);
        setSelectedPromptIds([]);
        setIsBatchDeleteOpen(false);
    };

    const columns: ProColumns<Prompt>[] = [
        {
            title: "封面",
            dataIndex: "coverUrl",
            width: 88,
            render: (_, item) => <Image src={item.coverUrl || "/logo.svg"} alt={item.title} width={56} height={42} style={{ objectFit: "cover", borderRadius: 6 }} preview={{ mask: "放大" }} fallback="/logo.svg" />,
        },
        {
            title: "标题",
            dataIndex: "title",
            width: 260,
            render: (_, item) => (
                <Typography.Link strong ellipsis style={{ maxWidth: 260, display: "block" }} onClick={() => setDetailPrompt(item)}>
                    {item.title}
                </Typography.Link>
            ),
        },
        {
            title: "分类",
            dataIndex: "category",
            width: 150,
            render: (_, item) => <Typography.Text type="secondary">{categoryName(item.category)}</Typography.Text>,
        },
        {
            title: "标签",
            dataIndex: "tags",
            width: 180,
            render: (_, item) => (
                <Space size={[4, 4]} wrap>
                    {(item.tags || []).slice(0, 3).map((tag) => (
                        <Tag key={tag}>{tag}</Tag>
                    ))}
                </Space>
            ),
        },
        {
            title: "操作",
            key: "actions",
            width: 112,
            render: (_, item) => (
                <Space size={4}>
                    <Tooltip title="详情">
                        <Button type="text" size="small" icon={<EyeOutlined />} onClick={() => setDetailPrompt(item)} />
                    </Tooltip>
                    <Tooltip title="编辑">
                        <Button type="text" size="small" icon={<EditOutlined />} onClick={() => setEditingPrompt(item)} />
                    </Tooltip>
                    <Tooltip title="删除">
                        <Button danger type="text" size="small" icon={<DeleteOutlined />} onClick={() => setDeletingPrompt(item)} />
                    </Tooltip>
                </Space>
            ),
        },
    ];

    return (
        <main style={{ padding: 24 }}>
            <Flex vertical gap={16}>
                <Card variant="borderless">
                    <Form layout="vertical">
                        <Row gutter={16} align="bottom">
                            <Col flex="360px">
                                <Form.Item label="关键词">
                                    <Input.Search value={keywordText} placeholder="搜索标题或提示词" allowClear enterButton={<SearchOutlined />} onSearch={() => searchPrompts(keywordText)} onChange={(event) => setKeywordText(event.target.value)} />
                                </Form.Item>
                            </Col>
                            <Col flex="220px">
                                <Form.Item label="分组">
                                    <Select value={category} onChange={changeCategory} options={categoryOptions} />
                                </Form.Item>
                            </Col>
                            <Col flex="220px">
                                <Form.Item label="标签">
                                    <Select mode="multiple" allowClear maxTagCount="responsive" value={tag} onChange={changeTag} options={tagOptions} placeholder="全部标签" />
                                </Form.Item>
                            </Col>
                            <Col flex="none">
                                <Form.Item>
                                    <Space>
                                        <Button
                                            onClick={() => {
                                                setKeywordText("");
                                                resetFilters();
                                            }}
                                        >
                                            重置
                                        </Button>
                                        <Button type="primary" icon={<ReloadOutlined />} onClick={() => searchPrompts(keywordText)}>
                                            查询
                                        </Button>
                                    </Space>
                                </Form.Item>
                            </Col>
                        </Row>
                    </Form>
                </Card>
                <ProTable<Prompt>
                    rowKey="id"
                    columns={columns}
                    dataSource={prompts}
                    loading={isLoading}
                    search={false}
                    defaultSize="middle"
                    tableLayout="fixed"
                    cardProps={{ variant: "borderless" }}
                    headerTitle={
                        <Space>
                            <Typography.Text strong>提示词列表</Typography.Text>
                            <Tag>{total} 条</Tag>
                        </Space>
                    }
                    options={{ density: true, setting: true, reload: () => void refreshPrompts() }}
                    rowSelection={{ selectedRowKeys: selectedPromptIds, onChange: (keys) => setSelectedPromptIds(keys.map(String)) }}
                    toolBarRender={() => [
                        <Button key="batch-delete" danger icon={<DeleteOutlined />} disabled={!selectedPromptIds.length} onClick={() => setIsBatchDeleteOpen(true)}>
                            批量删除{selectedPromptIds.length ? ` ${selectedPromptIds.length}` : ""}
                        </Button>,
                        <Button key="sync" icon={<SyncOutlined />} onClick={() => setIsSyncOpen(true)}>
                            提示词源
                        </Button>,
                        <Button key="sync-all" icon={<SyncOutlined />} loading={isSyncing} onClick={() => void syncAllCategories()}>
                            全部同步
                        </Button>,
                        <Button key="add" type="primary" icon={<PlusOutlined />} onClick={() => setEditingPrompt({ category: defaultCategory, tags: [] })}>
                            新增
                        </Button>,
                    ]}
                    pagination={{
                        current: page,
                        pageSize,
                        total,
                        showSizeChanger: true,
                        pageSizeOptions: [10, 20, 50, 100],
                        showTotal: (value) => `共 ${value} 条`,
                        onChange: (nextPage, nextPageSize) => (nextPageSize !== pageSize ? changePageSize(nextPageSize) : changePage(nextPage)),
                    }}
                />
            </Flex>

            <Modal title={editingPrompt?.id ? "编辑提示词" : "新增提示词"} open={Boolean(editingPrompt)} width={720} onCancel={() => setEditingPrompt(null)} onOk={() => void savePrompt()} okText="保存" cancelText="取消" destroyOnHidden>
                <Form form={form} layout="vertical" requiredMark={false}>
                    <Form.Item name="title" label="标题" rules={[{ required: true, message: "请输入标题" }]}>
                        <Input />
                    </Form.Item>
                    <Form.Item name="category" label="分类">
                        <Select options={categories.map((item) => ({ label: item.name, value: item.category }))} />
                    </Form.Item>
                    <Form.Item name="coverUrl" label="封面 URL">
                        <Input />
                    </Form.Item>
                    <Form.Item name="tagText" label="标签，用逗号分隔">
                        <Input />
                    </Form.Item>
                    <Form.Item name="prompt" label="提示词" rules={[{ required: true, message: "请输入提示词" }]}>
                        <Input.TextArea rows={6} />
                    </Form.Item>
                </Form>
            </Modal>

            <Modal title="提示词详情" open={Boolean(detailPrompt)} width={760} onCancel={() => setDetailPrompt(null)} footer={<Button onClick={() => setDetailPrompt(null)}>关闭</Button>}>
                {detailPrompt ? (
                    <Flex vertical gap={14}>
                        <Flex gap={14} align="start">
                            <Image src={detailPrompt.coverUrl || "/logo.svg"} alt={detailPrompt.title} width={116} height={84} style={{ objectFit: "cover", borderRadius: 8 }} preview={{ mask: "放大" }} fallback="/logo.svg" />
                            <Flex vertical gap={8} style={{ minWidth: 0 }}>
                                <Typography.Title level={5} style={{ margin: 0 }}>
                                    {detailPrompt.title}
                                </Typography.Title>
                                <Space wrap>
                                    <Tag>{categoryName(detailPrompt.category)}</Tag>
                                    {(detailPrompt.tags || []).map((tag) => (
                                        <Tag key={tag}>{tag}</Tag>
                                    ))}
                                </Space>
                            </Flex>
                        </Flex>
                        {detailPrompt.preview ? (
                            <Typography.Paragraph type="secondary" style={{ margin: 0 }}>
                                {detailPrompt.preview}
                            </Typography.Paragraph>
                        ) : null}
                        <Input.TextArea value={detailPrompt.prompt} rows={8} readOnly />
                        <Space>
                            <Button icon={<CopyOutlined />} onClick={() => copyText(detailPrompt.prompt)}>
                                复制提示词
                            </Button>
                            {detailPrompt.githubUrl ? (
                                <Button icon={<ExportOutlined />} href={detailPrompt.githubUrl} target="_blank">
                                    远程源
                                </Button>
                            ) : null}
                        </Space>
                    </Flex>
                ) : null}
            </Modal>

            <Modal
                title="提示词源管理"
                open={isSyncOpen}
                width={780}
                onCancel={() => !isSyncing && setIsSyncOpen(false)}
                mask={{ closable: !isSyncing }}
                footer={
                    <Space>
                        <Button type="primary" icon={<PlusOutlined />} disabled={isSyncing} onClick={() => setEditingCategory({ remote: true, enabled: true, isNew: true })}>
                            新增来源
                        </Button>
                        <Button disabled={isSyncing} onClick={() => setIsSyncOpen(false)}>
                            关闭
                        </Button>
                    </Space>
                }
            >
                <Table
                    rowKey="category"
                    dataSource={categories}
                    pagination={false}
                    columns={[
                        {
                            title: "启用",
                            dataIndex: "enabled",
                            width: 68,
                            render: (_, item) => <Switch size="small" checked={item.enabled !== false} disabled={isSyncing || isMutatingCategory} onChange={(enabled) => void saveCategory({ ...item, enabled, isNew: false }).catch(() => {})} />,
                        },
                        {
                            title: "来源",
                            dataIndex: "name",
                            render: (_, item) => (
                                <Flex align="center" gap={8} wrap>
                                    <span>{item.name}</span>
                                    <Tag>{item.builtIn ? "内置" : "自定义"}</Tag>
                                    {!item.remote ? <Tag>手工</Tag> : null}
                                    {item.githubUrl ? (
                                        <Typography.Link href={item.githubUrl} target="_blank">
                                            <ExportOutlined />
                                        </Typography.Link>
                                    ) : null}
                                </Flex>
                            ),
                        },
                        {
                            title: "操作",
                            key: "sync",
                            width: 210,
                            render: (_, item) => (
                                <Space size={4}>
                                    {item.remote ? (
                                        <Button type="primary" size="small" loading={isSyncing} disabled={item.enabled === false} onClick={() => void syncCategory(item.category).catch(() => {})}>
                                            同步
                                        </Button>
                                    ) : null}
                                    {!item.builtIn ? <Button size="small" onClick={() => setEditingCategory({ ...item, isNew: false })}>编辑</Button> : null}
                                    {!item.builtIn ? (
                                        <Popconfirm title={`删除「${item.name}」并清空该分类提示词？`} okText="删除" cancelText="取消" onConfirm={() => void deleteCategory(item.category).catch(() => {})}>
                                            <Button danger size="small" disabled={isMutatingCategory}>删除</Button>
                                        </Popconfirm>
                                    ) : null}
                                </Space>
                            ),
                        },
                    ]}
                />
            </Modal>

            <Modal title={editingCategory?.isNew ? "新增提示词源" : "编辑提示词源"} open={Boolean(editingCategory)} width={560} onCancel={() => setEditingCategory(null)} onOk={() => void handleSaveCategory()} okText="保存" cancelText="取消" destroyOnHidden>
                <Form form={categoryForm} layout="vertical" requiredMark={false}>
                    <Form.Item name="name" label="名称" rules={[{ required: true, message: "请输入来源名称" }]}>
                        <Input />
                    </Form.Item>
                    <Form.Item name="category" label="分类编码（创建后不可修改）" rules={[{ required: true, message: "请输入分类编码" }]}>
                        <Input disabled={!editingCategory?.isNew} placeholder="例如：my-prompts" />
                    </Form.Item>
                    <Form.Item name="description" label="说明">
                        <Input />
                    </Form.Item>
                    <Form.Item name="remote" label="远程 JSON 源" valuePropName="checked">
                        <Switch />
                    </Form.Item>
                    {isCategoryRemote ? (
                        <>
                            <Form.Item name="sourceUrl" label="JSON 地址" rules={[{ required: true, message: "请输入 JSON 地址" }]}>
                                <Input placeholder="https://raw.githubusercontent.com/.../prompts.json" />
                            </Form.Item>
                            <Form.Item name="githubUrl" label="主页 / 仓库地址（可选）">
                                <Input />
                            </Form.Item>
                            <Form.Item
                                name="fieldMapJson"
                                className="[&_.ant-form-item-label>label]:w-full"
                                label={
                                    <div className="flex w-full items-center justify-between gap-2">
                                        <span>字段映射 JSON（可选，标准 JSON 留空即可）</span>
                                        <Button
                                            size="small"
                                            icon={<CopyOutlined />}
                                            onClick={(e) => {
                                                e.preventDefault();
                                                copyText(promptFieldMapAIPrompt(categoryForm.getFieldValue("sourceUrl")), "配置说明已复制，请到你的 AI 里粘贴");
                                            }}
                                        >
                                            复制给 AI
                                        </Button>
                                    </div>
                                }
                            >
                                <Input.TextArea rows={3} placeholder='{"listPath":"data.items","title":"name","prompt":"content","coverUrl":"image","tags":"tags"}' />
                            </Form.Item>
                        </>
                    ) : null}
                </Form>
            </Modal>

            <Modal
                title="删除提示词"
                open={Boolean(deletingPrompt)}
                onCancel={() => setDeletingPrompt(null)}
                onOk={async () => {
                    if (!deletingPrompt) return;
                    await deletePrompt(deletingPrompt.id);
                    setDeletingPrompt(null);
                }}
                okText="删除"
                okButtonProps={{ danger: true }}
                cancelText="取消"
            >
                确定删除「{deletingPrompt?.title}」吗？删除后会从当前分类中删除。
            </Modal>

            <Modal title="批量删除提示词" open={isBatchDeleteOpen} onCancel={() => setIsBatchDeleteOpen(false)} onOk={() => void batchDeletePrompts()} okText="删除" okButtonProps={{ danger: true }} cancelText="取消">
                确定删除已选中的 {selectedPromptIds.length} 条提示词吗？删除后会从当前分类中删除。
            </Modal>
        </main>
    );
}
