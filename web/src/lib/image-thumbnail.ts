const CANVAS_IMAGE_PREVIEW_MAX_EDGE = 768;

type ImageSourceChoice = {
    previewUrl?: string;
    originalUrl: string;
    naturalWidth?: number;
    naturalHeight?: number;
    renderedWidth: number;
    renderedHeight: number;
    scale: number;
    devicePixelRatio?: number;
};

export function needsOriginalImage({ naturalWidth, naturalHeight, renderedWidth, renderedHeight, scale, devicePixelRatio = globalThis.devicePixelRatio || 1 }: Omit<ImageSourceChoice, "previewUrl" | "originalUrl">) {
    if (!naturalWidth || !naturalHeight) return true;
    const naturalLongEdge = Math.max(naturalWidth || 0, naturalHeight || 0);
    const previewLongEdge = naturalLongEdge > 0 ? Math.min(CANVAS_IMAGE_PREVIEW_MAX_EDGE, naturalLongEdge) : CANVAS_IMAGE_PREVIEW_MAX_EDGE;
    const requiredLongEdge = Math.max(renderedWidth, renderedHeight) * scale * devicePixelRatio;
    return requiredLongEdge > previewLongEdge || naturalLongEdge <= CANVAS_IMAGE_PREVIEW_MAX_EDGE;
}

export function pickImageSource(choice: ImageSourceChoice) {
    return choice.previewUrl && !needsOriginalImage(choice) ? choice.previewUrl : choice.originalUrl;
}

export async function createImageThumbnail(blob: Blob) {
    const bitmap = await createImageBitmap(blob);
    const scale = Math.min(1, CANVAS_IMAGE_PREVIEW_MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    if (scale === 1) {
        bitmap.close();
        return undefined;
    }
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) {
        bitmap.close();
        return undefined;
    }
    context.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    return new Promise<Blob | undefined>((resolve) => canvas.toBlob((result) => resolve(result || undefined), "image/webp", 0.86));
}
