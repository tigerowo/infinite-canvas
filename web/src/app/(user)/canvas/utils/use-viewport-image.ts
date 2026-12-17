import { useEffect, useState } from "react";
import { ensureImagePreview, previewUrlFor } from "@/services/image-storage";

type Display = { key: string; source: string; url: string };

// Only mounted nodes request previews. Keep the previous resolution during zoom,
// but never show another node or an older generation of the same node.
export function useViewportImage(key: string, source: string, original: string, storageKey: string | undefined, fullSize: boolean) {
    const [display, setDisplay] = useState<Display>();
    const current = display?.key === key && display.source === source ? display.url : undefined;
    const cached = previewUrlFor(key, source);

    useEffect(() => {
        if (!original || (fullSize && current === original) || (!fullSize && current && current === cached)) return;
        let disposed = false;
        const show = async (url: string) => {
            if (disposed || url === current) return;
            const image = new Image();
            image.src = url;
            try {
                await image.decode();
            } catch {
                if (url !== original) url = original;
                else if (current) return;
            }
            if (!disposed) setDisplay({ key, source, url });
        };
        const timer = window.setTimeout(async () => {
            if (fullSize) {
                void show(original);
                return;
            }
            const preview = await ensureImagePreview(key, original, storageKey, source);
            if (!disposed) void show(preview || original);
        }, current || cached ? 130 : 0);
        return () => {
            disposed = true;
            window.clearTimeout(timer);
        };
    }, [key, source, original, storageKey, fullSize, current, cached]);

    return current || cached || undefined;
}
