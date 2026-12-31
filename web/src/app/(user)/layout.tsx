"use client";

import { useEffect, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";

import { AnnouncementBanner } from "@/components/layout/announcement-banner";
import { AppConfigModal } from "@/components/layout/app-config-modal";
import { AppSidebar } from "@/components/layout/app-sidebar";
import { fetchSessionConfig } from "@/services/api/user-config";
import { useUserStore } from "@/stores/use-user-store";

const protectedPrefixes = ["/asset-library"];

export default function UserLayout({ children }: { children: ReactNode }) {
    const pathname = usePathname();
    const router = useRouter();
    const user = useUserStore((state) => state.user);
    const isReady = useUserStore((state) => state.isReady);
    const isCanvasEditor = /^\/canvas\/[^/]+/.test(pathname);
    const isProtectedPage = protectedPrefixes.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));

    useEffect(() => {
        if (!isReady || !isProtectedPage || user) return;
        router.replace(`/login?redirect=${encodeURIComponent(pathname)}`);
    }, [isProtectedPage, isReady, pathname, router, user]);

    useEffect(() => {
        if (!isReady || !user) return;
        const token = useUserStore.getState().token;
        if (!token) return;
        fetchSessionConfig(token).then(async (config) => {
            const syncEnabled = config.syncCapabilities?.userData === true;
            await import("@/app/(user)/canvas/stores/use-canvas-store");
            const { useAssetStore } = await import("@/stores/use-asset-store");
            if (useUserStore.getState().token === token) void useAssetStore.getState().hydrateAccountAssets(token, syncEnabled);
        }).catch(() => { });
    }, [isReady, user]);

    return (
        <div className="flex h-dvh flex-col overflow-hidden bg-background text-foreground">
            {!isCanvasEditor && <AnnouncementBanner />}
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
                {!isCanvasEditor && <AppSidebar />}
                <div className="min-h-0 min-w-0 flex-1 overflow-hidden">{isProtectedPage && (!isReady || !user) ? null : children}</div>
            </div>
            <AppConfigModal />
        </div>
    );
}
