import { apiGet, compactApiParams } from "@/services/api/request";

export type Prompt = {
    id: string;
    title: string;
    coverUrl: string;
    prompt: string;
    tags: string[];
    category: string;
    githubUrl: string;
    preview: string;
    createdAt: string;
    updatedAt: string;
};

export const ALL_PROMPTS_OPTION = "全部";

export type PromptCategoryItem = {
    category: string;
    name: string;
    description: string;
    githubUrl: string;
    remote: boolean;
    builtIn: boolean;
};

export type PromptListResponse = {
    items: Prompt[];
    tags: string[];
    categories: string[];
    total: number;
};

export async function fetchPromptCategories() {
    return apiGet<PromptCategoryItem[]>("/api/prompt-categories");
}

export async function fetchPrompts({ keyword = "", tag = [], category = ALL_PROMPTS_OPTION, exclude = [], skipTags = false, page, pageSize }: { keyword?: string; tag?: string[]; category?: string; exclude?: string[]; skipTags?: boolean; page?: number; pageSize?: number } = {}) {
    return apiGet<PromptListResponse>(
        "/api/prompts",
        compactApiParams({
            ...(keyword ? { keyword } : {}),
            ...(tag.length ? { tag } : {}),
            ...(category !== ALL_PROMPTS_OPTION ? { category } : {}),
            ...(exclude.length ? { exclude } : {}),
            ...(skipTags ? { skipTags: "1" } : {}),
            ...(page ? { page } : {}),
            ...(pageSize ? { pageSize } : {}),
        }),
    );
}

export function formatPromptDate(value: string) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "" : new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

export function promptFieldMapAIPrompt(sourceUrl?: string) {
    const url = sourceUrl?.trim();
    return [
        "请根据下面我提供的提示词 JSON 数据样例，帮我生成用于「提示词源」的字段映射 JSON 对象。",
        ...(url ? ["", `当前 JSON 地址：${url}`] : []),
        "",
        "规则说明：",
        '1. 只输出一个合法的扁平 JSON 对象（不要注释，不要多余说明），键只能从以下 7 个中选择，值为对应字段名或点号嵌套路径（如 "data.items"、"meta.title"，不支持数组下标如 [0]）：',
        "   - listPath：当根节点是对象时，提示词数组所在路径；根节点本身就是数组时省略。",
        "   - title：标题字段（默认已自动识别 title / title_cn / title_en / name）。",
        "   - prompt：提示词正文字段（默认已自动识别 prompt / text / content）。",
        "   - coverUrl：封面图片字段，支持相对路径（默认已自动识别 coverUrl / cover_url / image / primary_image_url）。",
        "   - tags：标签字段，支持字符串数组或逗号/斜杠/顿号分隔字符串（默认已自动识别 tags / category_cn / category）。",
        "   - preview：说明/预览字段（默认已自动识别 preview / description / note）。",
        "   - createdAt：创建时间字段（默认已自动识别 createdAt / created_at / added_at）。",
        "2. 已经命中上面默认自动识别名称的键请省略，只保留需要映射的键；如果全部字段都已命中且根节点就是数组，直接回复“无需配置，留空即可”。",
        "",
        "下面是我要对接的 JSON 样例：",
    ].join("\n");
}
