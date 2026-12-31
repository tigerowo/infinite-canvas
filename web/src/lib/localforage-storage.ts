import localforage from "localforage";
import type { StateStorage } from "zustand/middleware";

localforage.config({
    name: "infinite-canvas",
    storeName: "app_state",
});

const store = (storeName: string) => localforage.createInstance({ name: "infinite-canvas", storeName });
export const channelTranslations = store("channel_translations");
export const imageLogStore = store("image_generation_logs");
export const videoLogStore = store("video_generation_logs");
export const categoryStore = store("image_generation_categories");
export const previewStore = store("image_previews");
export const imageFiles = store("image_files");
export const mediaFiles = store("media_files");
export const canvasSummaries = store("canvas_summaries");
export const canvasProjects = store("canvas_projects");

// 两个工作台共用一个库，先完成建表再读取，避免另一个标签页升级时关闭连接。
let historyReady: Promise<void> | undefined;
export function readyGenerationHistory() {
    return historyReady ??= navigator.locks?.request<void>("infinite-canvas:history", async () => {
        for (const db of [localforage, channelTranslations, imageLogStore, videoLogStore, categoryStore, previewStore, imageFiles, mediaFiles, canvasSummaries, canvasProjects]) await db.ready();
    });
}

export const localForageStorage: StateStorage = {
    getItem: async (name) => {
        if (typeof window === "undefined") return null;
        try {
            await readyGenerationHistory();
            return (await localforage.getItem<string>(name)) || null;
        } catch {
            return window.localStorage.getItem(name);
        }
    },
    setItem: async (name, value) => {
        if (typeof window === "undefined") return;
        try {
            await readyGenerationHistory();
            await localforage.setItem(name, value);
        } catch {
            window.localStorage.setItem(name, value);
        }
    },
    removeItem: async (name) => {
        if (typeof window === "undefined") return;
        try {
            await readyGenerationHistory();
            await localforage.removeItem(name);
        } catch {
            window.localStorage.removeItem(name);
        }
    },
};
