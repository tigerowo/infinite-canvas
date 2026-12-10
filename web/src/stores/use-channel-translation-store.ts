import localforage from "localforage";
import { create } from "zustand";

import { translationModelFields, type ChannelTranslation } from "@/lib/channel-parameter-translation";
import { channelIdForActiveModel, localChannelForActiveModel, type AiConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";

const storage = localforage.createInstance({ name: "infinite-canvas", storeName: "channel_translations" });
let writeQueue = Promise.resolve();
type AccountChannelFields = Record<string, Record<string, string[]>>;

async function parseAccountFields(records: Record<string, string>): Promise<AccountChannelFields> {
    const entries = await Promise.all(Object.entries(records).map(async ([channelId, source]) => [channelId, await translationModelFields(source).catch(() => ({}))] as const));
    return Object.fromEntries(entries);
}

type TranslationStore = {
    accounts: Record<string, Record<string, string>>;
    fields: Record<string, AccountChannelFields>;
    revisions: Record<string, number>;
    load: (accountId: string) => Promise<Record<string, string>>;
    list: (accountId: string, channelIds: string[]) => Promise<ChannelTranslation[]>;
    save: (accountId: string, channelId: string, source: string) => Promise<void>;
    replace: (accountId: string, records: ChannelTranslation[], expectedRevision?: number) => Promise<void>;
};

export const useChannelTranslationStore = create<TranslationStore>((set, get) => ({
    accounts: {},
    fields: {},
    revisions: {},
    load: async (accountId) => {
        await writeQueue;
        const cached = get().accounts[accountId];
        if (cached) return cached;
        const records = (await storage.getItem<Record<string, string>>(encodeURIComponent(accountId))) || {};
        const parsedFields = await parseAccountFields(records);
        if (get().accounts[accountId]) return get().accounts[accountId];
        set((state) => ({ accounts: { ...state.accounts, [accountId]: records }, fields: { ...state.fields, [accountId]: parsedFields } }));
        return records;
    },
    list: async (accountId, channelIds) => {
        const records = await get().load(accountId);
        return channelIds.filter((id) => records[id]).map((channelId) => ({ channelId, parameterTranslation: records[channelId] }));
    },
    save: async (accountId, channelId, source) => {
        if (!channelId) throw new Error("缺少渠道 ID");
        const next = writeQueue.then(async () => {
            const records = { ...(get().accounts[accountId] || (await storage.getItem<Record<string, string>>(encodeURIComponent(accountId))) || {}) };
            if (source.trim()) records[channelId] = source.trim();
            else delete records[channelId];
            await storage.setItem(encodeURIComponent(accountId), records);
            const parsedFields = await parseAccountFields(records);
            set((state) => ({ accounts: { ...state.accounts, [accountId]: records }, fields: { ...state.fields, [accountId]: parsedFields }, revisions: { ...state.revisions, [accountId]: (state.revisions[accountId] || 0) + 1 } }));
        });
        writeQueue = next.catch(() => undefined);
        return next;
    },
    replace: async (accountId, records, expectedRevision) => {
        const next = writeQueue.then(async () => {
            if (expectedRevision !== undefined && expectedRevision !== (get().revisions[accountId] || 0)) return;
            const values = Object.fromEntries(records.filter((item) => item.parameterTranslation.trim()).map((item) => [item.channelId, item.parameterTranslation]));
            // 云端原文仍可在内存使用，本地缓存失败不阻断其他账号配置加载。
            await storage.setItem(encodeURIComponent(accountId), values).catch(() => undefined);
            const parsedFields = await parseAccountFields(values);
            set((state) => ({ accounts: { ...state.accounts, [accountId]: values }, fields: { ...state.fields, [accountId]: parsedFields } }));
        });
        writeQueue = next.catch(() => undefined);
        return next;
    },
}));

export function channelTranslationModelFields(config: AiConfig, model: string, kind: "video" | "audio", localFields?: AccountChannelFields): string[] {
    if (!model) return [];
    const preferredId = kind === "video" ? config.videoChannelId : config.audioChannelId;
    const scoped = { ...config, model, activeChannelId: preferredId || config.activeChannelId };
    if (scoped.channelMode === "remote") {
        const channel = scoped.publicChannels.find((item) => item.id === preferredId && item.models?.includes(model))
            || scoped.publicChannels.find((item) => item.id === channelIdForActiveModel(scoped) && item.models?.includes(model))
            || scoped.publicChannels.find((item) => item.models?.includes(model));
        return channel?.parameterTranslationFields?.[model] || [];
    }
    const channelId = localChannelForActiveModel(scoped)?.id || "";
    if (!channelId) return [];
    const accountId = useUserStore.getState().user?.id || "guest";
    return (localFields ?? useChannelTranslationStore.getState().fields[accountId])?.[channelId]?.[model] || [];
}

export function useTranslationModelFields(config: AiConfig, model: string, kind: "video" | "audio"): string[] {
    const accountId = useUserStore((state) => state.user?.id || "guest");
    const localFields = useChannelTranslationStore((state) => state.fields[accountId]);
    return channelTranslationModelFields(config, model, kind, localFields);
}
