export function modelKey(modelName: string) {
    return modelName.trim().toLowerCase().replace(/[._/]+/g, "-");
}

export const SEEDANCE_25_FLASH = /^(?:doubao-)?seedance-2-5-flash$/;

export function isKlingV45Model(modelName: string) {
    return /\bkling[- ]?v?4-5\b/.test(modelKey(modelName));
}

export function isCogVideoX3Model(modelName: string) {
    return modelKey(modelName) === "cogvideox-3";
}

export function isAgnesVideoV25Model(modelName: string) {
    return modelKey(modelName).startsWith("agnes-video-2-5");
}

export function isWan3VideoModel(modelName: string) {
    const model = modelKey(modelName);
    return model === "wan3-0-video" || model === "wan3-0-video-prime";
}

export const COGVIDEOX3_DURATIONS = ["5", "10"] as const;

export function normalizeCogVideoX3Duration(value: string) {
    const seconds = Number(value) || 5;
    return Math.abs(seconds - 5) <= Math.abs(seconds - 10) ? COGVIDEOX3_DURATIONS[0] : COGVIDEOX3_DURATIONS[1];
}

export function videoDurationOptionsForModel(modelName: string) {
    const model = modelKey(modelName);
    if (isKlingV45Model(model)) return Array.from({ length: 43 }, (_, i) => i + 3);
    if (model === "apimart-zoe") return [-1, ...Array.from({ length: 27 }, (_, index) => index + 4)];
    if (model === "magi-2") return Array.from({ length: 27 }, (_, index) => index + 4);
    if (model === "happywan" || model === "happywan-prime") return [-1, ...Array.from({ length: 44 }, (_, index) => index + 2)];
    if (model.includes("wan3")) return [-1, ...Array.from({ length: 29 }, (_, index) => index + 2)];
    if (model.includes("sora-2")) return [4, 8, 12, 16, 20];
    if (model.includes("veo3-1") || model.includes("veo-3-1")) return [4, 6, 8];
    if (model.includes("minimax-hailuo-02")) return [5, 10];
    if (model.includes("minimax-hailuo-2-3")) return [6, 10];
    if (model.includes("omni-flash-ext")) return [4, 6, 8, 10];
    if (model.includes("wan2-5") || model.includes("wan2.5")) return [5, 10];
    if (model === "wan2-6") return [5, 10, 15];
    return null;
}

export function supportsVideoFrameReferences(modelName: string, protocol = "") {
    if (protocol === "autodl") return modelName === "minimax_h3_b99_002" || modelName === "minimax_h3_lightx2v";
    const model = modelKey(modelName);
    return (
        isKlingV45Model(model) ||
        isAgnesVideoV25Model(model) ||
        isCogVideoX3Model(model) ||
        model === "bytedance-seedance-2" ||
        model === "bytedance-seedance-2-fast" ||
        model === "bytedance-seedance-2-mini" ||
        model === "bytedance-seedance-2-5" ||
        model === "wan-2-7-image-to-video" ||
        model === "bytedance-v1-lite-image-to-video" ||
        model === "hailuo-02-image-to-video-standard" ||
        model === "hailuo-02-image-to-video-pro" ||
        model === "kling-v2-1-pro" ||
        model === "kling-v2-5-turbo-image-to-video-pro" ||
        model === "minimax-h3-image-to-video" ||
        model === "minimax-h3" ||
        model === "minimax-h3-lite" ||
        (model.includes("seedance-2-5") || model.includes("seedance2-5") || model.includes("sd2")) ||
        (model.includes("seedance-2-0") || model.includes("seedance2-0")) ||
        (model.includes("seedance-1-5") || model.includes("seedance1-5")) ||
        (model.includes("seedance-1-0") || model.includes("seedance1-0")) ||
        model === "happyhorse-1-1" ||
        (protocol === "tokendance" && model === "happyhorse-1-1-i2v") ||
        (protocol === "apimart" && (isWan3VideoModel(model) || model === "happywan" || model === "happywan-prime" || model === "magi-2" || model === "apimart-zoe" || model === "gemini-omni-1-2-flash-ext")) ||
        (protocol === "tokendance" && [
            "happyhorse-1-0-i2v", "minimax-h3-max",
            "wan3-0-video", "wan3-0-video-prime",
            "kling-3-0", "kling-3-0-turbo", "kling-3-0-omni",
        ].includes(model)) ||
        (protocol === "gemini" && (model.startsWith("veo-3-1") || model.startsWith("veo3-1"))) ||
        (model.includes("veo3-1") && model.includes("official")) ||
        model.includes("minimax-hailuo-02") ||
        model.includes("skyreels-v4") ||
        model.includes("pixverse-v6") ||
        model.includes("viduq3") ||
        model.includes("vidu-q3")
    );
}

export function supportsVideoAudioGeneration(modelName: string) {
    const model = modelKey(modelName);
    if (model.includes("motion-control")) return false;
    return (
        isCogVideoX3Model(model) ||
        model === "happywan" || model === "happywan-prime" ||
        model === "magi-2" ||
        model === "apimart-zoe" ||
        model === "kling-2-6-text-to-video" ||
        model === "kling-2-6-image-to-video" ||
        model === "kling-text-to-video" ||
        model === "kling-image-to-video" ||
        model === "bytedance-seedance-2" ||
        model === "bytedance-seedance-2-fast" ||
        model === "bytedance-seedance-2-mini" ||
        model === "bytedance-seedance-2-5" ||
        model === "wan-2-6-flash-image-to-video" ||
        model === "wan-2-6-flash-video-to-video" ||
        model.includes("bytedance-seedance-1-5") ||
        (model.includes("seedance-2-5") || model.includes("seedance2-5") || model.includes("sd2")) ||
        (model.includes("seedance-2-0") || model.includes("seedance2-0")) ||
        (model.includes("seedance-1-5") || model.includes("seedance1-5")) ||
        (model.includes("veo") && model.includes("official")) ||
        model === "wan2-6" ||
        model === "wan2-6-i2v-flash" ||
        model.includes("kling-v2-6") ||
        model.includes("kling-2-6") ||
        ((model.includes("kling-v3") || model.includes("kling-3-0")) && !model.includes("turbo")) ||
        model.includes("pixverse-v6") ||
        model.includes("viduq3-pro") ||
        model.includes("vidu-q3-pro") ||
        model.includes("viduq3-turbo")
    );
}
