"use client";

import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { App, Button, Modal, theme } from "antd";
import { Pause, Play, X } from "lucide-react";

import { canvasThemes } from "@/lib/canvas-theme";
import { downloadRemoteMedia, resolveMediaUrl } from "@/services/file-storage";
import { useThemeStore } from "@/stores/use-theme-store";
import type { VideoRange } from "../types";

type CanvasNodeVideoTrimDialogProps = {
    src: string;
    title?: string;
    storageKey?: string;
} & (
    | { edit?: never; onClose: () => void; onConfirm: (file: File) => Promise<boolean> | boolean }
    | { edit: { ranges: VideoRange[]; disabled?: boolean; hasVideo?: boolean; onDuration?: (duration: number) => void; change: (index: number, range?: Omit<VideoRange, "offset">) => void }; onClose?: never; onConfirm?: never }
);

type DragMode = "start" | "end" | "move" | "playhead";

const MIN_SECONDS = 0.5;
const THUMB_COUNT = 12;

export function CanvasNodeVideoTrimDialog({ src, title, edit, storageKey, onClose, onConfirm }: CanvasNodeVideoTrimDialogProps) {
    const { message } = App.useApp();
    const { token } = theme.useToken();
    const canvasTheme = canvasThemes[useThemeStore((state) => state.theme)];

    const videoRef = useRef<HTMLVideoElement | null>(null);
    const trackRef = useRef<HTMLDivElement | null>(null);
    const abortRef = useRef<AbortController | null>(null);
    const blobPromiseRef = useRef<Promise<Blob> | null>(null);
    const pendingSeekRef = useRef<number | null>(null);
    const dragCleanupRef = useRef<(() => void) | null>(null);
    const metaRef = useRef({ duration: 0, start: 0, end: 0 });
    const fallbackDurationRef = useRef(0);

    const [duration, setDuration] = useState(0);
    const [[start, end], setRange] = useState<[number, number]>([0, 0]);
    const [currentTime, setCurrentTime] = useState(0);
    const [playing, setPlaying] = useState(false);
    const [frames, setFrames] = useState<string[]>([]);
    const [submitting, setSubmitting] = useState(false);
    const [preview, setPreview] = useState<{ index: number; start: number; end: number } | null>(null);
    const inline = Boolean(edit);
    const hasNodeVideo = edit?.hasVideo;

    const tooShort = duration < MIN_SECONDS || Math.round((end - start) * 100) < 50;
    const startPct = duration > 0 ? (start / duration) * 100 : 0;
    const endPct = duration > 0 ? (end / duration) * 100 : 100;
    const playheadPct = duration > 0 ? clamp((currentTime / duration) * 100, 0, 100) : 0;

    const initDuration = (next: number) => {
        if (!Number.isFinite(next) || next <= 0 || metaRef.current.duration > 0) return;
        metaRef.current = { duration: next, start: 0, end: next };
        setDuration(next);
        setRange([0, next]);
        edit?.onDuration?.(next);
    };

    const seekVideo = (time: number) => {
        const clamped = clamp(time, 0, Math.max(0, metaRef.current.duration - 0.001));
        setCurrentTime(clamped);
        const video = videoRef.current;
        if (!video) return;
        if (!inline && video.seeking) {
            pendingSeekRef.current = clamped;
            return;
        }
        pendingSeekRef.current = null;
        video.currentTime = clamped;
    };

    const loadBlob = () => {
        if (blobPromiseRef.current) return blobPromiseRef.current;
        const signal = abortRef.current?.signal;
        const promise = resolveMediaUrl(storageKey, src)
            .then((url) => (signal?.aborted ? Promise.reject(new DOMException("Aborted", "AbortError")) : downloadRemoteMedia(url, { signal })))
            .catch((error) => {
                if (blobPromiseRef.current === promise) blobPromiseRef.current = null;
                throw error;
            });
        blobPromiseRef.current = promise;
        return promise;
    };

    useEffect(() => {
        const controller = new AbortController();
        abortRef.current = controller;
        void (async () => {
            let input: import("mediabunny").Input | undefined;
            try {
                const blob = await loadBlob();
                if (controller.signal.aborted) return;

                const { Input, ALL_FORMATS, BlobSource, CanvasSink } = await import("mediabunny");
                if (controller.signal.aborted) return;

                input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
                const videoTrack = await input.getPrimaryVideoTrack();
                if (!videoTrack || !(await videoTrack.canDecode())) return;

                const [trackDuration, mediaDuration] = await Promise.all([videoTrack.computeDuration(), input.computeDuration()]);
                if (controller.signal.aborted || !Number.isFinite(trackDuration) || trackDuration <= 0) return;
                fallbackDurationRef.current = mediaDuration;
                if (videoRef.current && videoRef.current.readyState >= 1) { initDuration(videoRef.current.duration); initDuration(mediaDuration); }
                if (inline) initDuration(mediaDuration);

                const timestamps = Array.from({ length: THUMB_COUNT }, (_, i) => (trackDuration * (i + 0.5)) / THUMB_COUNT);
                const nextFrames: string[] = [];
                for await (const wrapped of new CanvasSink(videoTrack, { height: 112 }).canvasesAtTimestamps(timestamps)) {
                    if (controller.signal.aborted) break;
                    if (wrapped?.canvas instanceof HTMLCanvasElement) {
                        nextFrames.push(wrapped.canvas.toDataURL("image/jpeg", 0.72));
                    }
                }
                if (!controller.signal.aborted && nextFrames.length > 0) setFrames(nextFrames);
            } catch {
                // 抽帧失败时静默回退到纯轨道，不影响实时预览与截取
            } finally {
                input?.dispose();
            }
        })();
        return () => {
            controller.abort();
            blobPromiseRef.current = null;
            dragCleanupRef.current?.();
        };
    }, [inline, src, storageKey]);

    useEffect(() => {
        if (!playing) return;
        let frameId = 0;
        const tick = () => {
            const video = videoRef.current;
            if (!video) return;
            const stopAt = metaRef.current.end;
            if (video.currentTime >= stopAt) {
                video.pause();
                video.currentTime = stopAt;
                setCurrentTime(stopAt);
                return;
            }
            setCurrentTime(video.currentTime);
            frameId = requestAnimationFrame(tick);
        };
        frameId = requestAnimationFrame(tick);
        return () => cancelAnimationFrame(frameId);
    }, [playing]);

    useEffect(() => {
        if (!inline) return;
        const candidate = trackRef.current?.closest("[data-node-id]")?.querySelector("video");
        const video = hasNodeVideo && candidate && !candidate.closest("[data-canvas-no-zoom]") ? candidate : null;
        videoRef.current = video;
        if (!video) return;
        const load = () => initDuration(video.duration);
        const sync = () => setCurrentTime(video.currentTime);
        load();
        sync();
        video.addEventListener("durationchange", load);
        video.addEventListener("timeupdate", sync);
        return () => {
            video.removeEventListener("durationchange", load);
            video.removeEventListener("timeupdate", sync);
        };
    }, [hasNodeVideo, inline, src]);

    const startDrag = (mode: DragMode, event: ReactPointerEvent, relative = false, index = -1) => {
        const { duration: total } = metaRef.current;
        const { start: originStart, end: originEnd } = edit?.ranges[index] ?? metaRef.current;
        const rect = trackRef.current?.getBoundingClientRect();
        if (event.button !== 0 || submitting || edit?.disabled || total < MIN_SECONDS || !rect?.width) return;

        event.preventDefault();
        event.stopPropagation();
        if (inline) videoRef.current?.focus({ preventScroll: true });
        videoRef.current?.pause();
        dragCleanupRef.current?.();

        const originX = event.clientX;
        const originTime = clamp(pendingSeekRef.current ?? videoRef.current?.currentTime ?? currentTime, originStart, originEnd);
        let moved = false;
        const timeAt = (x: number) => clamp(((x - rect.left) / rect.width) * total, 0, total);

        const anchor = timeAt(originX);
        const drawing = edit && index < 0;
        let min = 0, max = total;
        for (const range of edit?.ranges ?? []) {
            if (range.end <= (drawing ? anchor : originStart)) min = Math.max(min, range.end);
            if (range.start >= (drawing ? anchor : originEnd)) max = Math.min(max, range.start);
        }
        if (mode === "playhead" && !relative) seekVideo(clamp(anchor, originStart, originEnd));
        if (drawing && (edit.ranges.length >= 5 || max - min < MIN_SECONDS)) return;
        let draft: typeof preview = null;
        const update = (start: number, end: number) => {
            if (edit) {
                draft = { index: drawing ? edit.ranges.length : index, start, end };
                setPreview(draft);
            } else {
                metaRef.current = { duration: total, start, end };
                setRange([start, end]);
            }
        };

        const onMove = (moveEvent: PointerEvent) => {
            const delta = ((moveEvent.clientX - originX) / rect.width) * total;
            if (drawing) {
                const cursor = clamp(anchor + delta, min, max);
                if (Math.abs(cursor - anchor) < MIN_SECONDS) {
                    draft = null;
                    setPreview(null);
                    return;
                }
                update(Math.min(cursor, anchor), Math.max(cursor, anchor));
                seekVideo(cursor);
            } else if (mode === "start") {
                const nextStart = clamp(originStart + delta, min, originEnd - MIN_SECONDS);
                update(nextStart, originEnd);
                seekVideo(nextStart);
            } else if (mode === "end") {
                const nextEnd = clamp(originEnd + delta, originStart + MIN_SECONDS, max);
                update(originStart, nextEnd);
                seekVideo(nextEnd);
            } else if (mode === "move") {
                if (!moved && Math.abs(moveEvent.clientX - originX) < 3) return;
                moved = true;
                const span = originEnd - originStart;
                const nextStart = clamp(originStart + delta, min, Math.max(min, max - span));
                const nextEnd = Math.min(max, nextStart + span);
                update(nextStart, nextEnd);
                seekVideo(nextStart);
            } else {
                seekVideo(clamp(relative ? originTime + delta : timeAt(moveEvent.clientX), originStart, originEnd));
            }
        };

        const cleanup = () => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            window.removeEventListener("pointercancel", onUp);
            if (edit) setPreview(null);
            dragCleanupRef.current = null;
        };
        const onUp = (upEvent: PointerEvent) => {
            if (mode === "move" && !moved) seekVideo(clamp(timeAt(upEvent.clientX), originStart, originEnd));
            if (edit && draft && upEvent.type === "pointerup") {
                const minCs = Math.round(min * 100);
                const maxCs = max < total ? Math.round(max * 100) : Math.floor(total * 100 + 1e-6);
                const startCs = clamp(Math.round(draft.start * 100), minCs, Math.max(minCs, maxCs - 50));
                const endCs = clamp(Math.round(draft.end * 100), Math.min(maxCs, startCs + 50), maxCs);
                if (endCs - startCs >= 50) {
                    const start = startCs / 100;
                    const end = endCs / 100;
                    edit.change(draft.index, { start, end, label: `${start.toFixed(2)}-${end.toFixed(2)}` });
                }
            }
            cleanup();
        };

        dragCleanupRef.current = cleanup;
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
    };

    const togglePlay = useCallback(() => {
        const video = videoRef.current;
        const { duration: total, start: s, end: e } = metaRef.current;
        if (!video || submitting || total < MIN_SECONDS || Math.round((e - s) * 100) < 50) return;
        if (!video.paused) return video.pause();
        const effectiveTime = pendingSeekRef.current ?? video.currentTime;
        pendingSeekRef.current = null;
        if (video.ended || effectiveTime < s || effectiveTime >= e - 0.02) {
            video.currentTime = s;
            setCurrentTime(s);
        } else if (Math.abs(video.currentTime - effectiveTime) > 0.005) {
            video.currentTime = effectiveTime;
        }
        void video.play().catch((error) => {
            if (error?.name !== "AbortError") message.error("视频预览播放失败");
        });
    }, [message, submitting]);

    useEffect(() => {
        if (inline) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.code !== "Space") return;
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) togglePlay();
        };
        window.addEventListener("keydown", onKeyDown, true);
        return () => window.removeEventListener("keydown", onKeyDown, true);
    }, [inline, togglePlay]);

    const handleConfirm = async () => {
        if (!onConfirm || !onClose || tooShort || submitting) return;
        videoRef.current?.pause();
        setSubmitting(true);
        let hideLoading: (() => void) | undefined = message.loading("正在截取视频...", 0);
        let input: import("mediabunny").Input | undefined;
        let conversion: import("mediabunny").Conversion | undefined;

        try {
            const [{ Input, ALL_FORMATS, BlobSource, Output, Mp4OutputFormat, BufferTarget, Conversion, EncodedPacketSink }, blob] = await Promise.all([
                import("mediabunny"),
                loadBlob(),
            ]);
            input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
            const videoTrack = await input.getPrimaryVideoTrack();
            if (!videoTrack) throw new Error("该文件没有视频轨");

            const mediaDuration = await input.computeDuration();
            const videoDuration = await videoTrack.computeDuration();
            const safeEnd = end >= duration - 1e-3 ? Math.max(Math.min(end, mediaDuration), videoDuration) : Math.min(end, mediaDuration);
            const safeTrim = { start: Math.max(0, Math.min(start, safeEnd - MIN_SECONDS)), end: safeEnd };
            if (Math.round((safeTrim.end - safeTrim.start) * 100) < 50) throw new Error("请选择有效的起止时间，至少保留 0.5 秒");

            const audioTrack = await input.getPrimaryAudioTrack();
            const needsAudioClamp = Boolean(audioTrack && (safeTrim.start > 0 || (await audioTrack.getFirstTimestamp()) < 0));
            let needsVideoTranscode = false;
            if (safeTrim.start <= (await videoTrack.getFirstTimestamp()) && safeTrim.end < videoDuration - 1e-3) {
                let passedEnd = false;
                for await (const packet of new EncodedPacketSink(videoTrack).packets(undefined, undefined, { metadataOnly: true })) {
                    if (passedEnd && packet.timestamp < safeTrim.end) { needsVideoTranscode = true; break; }
                    if (packet.timestamp >= safeTrim.end) passedEnd = true;
                }
            }
            const target = new BufferTarget();
            conversion = await Conversion.init({
                input,
                output: new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target }),
                tracks: "primary",
                trim: safeTrim,
                video: needsVideoTranscode ? { forceTranscode: true } : undefined,
                audio: needsAudioClamp ? { process: (sample) => { if (sample.timestamp < 0) sample.setTimestamp(0); return sample; } } : undefined,
            });
            if (!conversion.isValid || !conversion.utilizedTracks.some((track) => track.isVideoTrack())) {
                throw new Error("当前浏览器无法处理该视频格式");
            }
            if (audioTrack && !conversion.utilizedTracks.some((track) => track.isAudioTrack())) {
                throw new Error("当前浏览器无法处理该视频的音轨");
            }
            await conversion.execute();
            if (abortRef.current?.signal.aborted) return;

            const file = new File([target.buffer!], `${(title || "视频").replace(/\.[^/.]+$/, "")} 截取.mp4`, { type: "video/mp4" });
            hideLoading();
            hideLoading = undefined;
            if (await onConfirm(file)) onClose();
        } catch (error) {
            if (!abortRef.current?.signal.aborted) message.error(error instanceof Error ? error.message : "视频截取失败");
        } finally {
            await conversion?.cancel().catch(console.error);
            input?.dispose();
            hideLoading?.();
            setSubmitting(false);
        }
    };

    if (!onClose) return renderTrack();

    return (
        <Modal
            className="!outline-none [&_*]:!outline-none"
            title="截取视频"
            open
            width={760}
            centered
            destroyOnHidden
            closable={!submitting}
            mask={{ closable: !submitting }}
            footer={null}
            onCancel={() => { if (!submitting) onClose(); }}
            modalRender={(content) => <div className="select-none" data-canvas-no-zoom>{content}</div>}
        >
            <div className="space-y-4">
                <div className="flex justify-center overflow-hidden rounded-xl bg-black">
                    <video
                        ref={videoRef}
                        src={src}
                        playsInline
                        preload="auto"
                        className="block max-h-[52vh] max-w-full object-contain"
                        onLoadedMetadata={(event) => { initDuration(event.currentTarget.duration); initDuration(fallbackDurationRef.current); }}
                        onDurationChange={(event) => initDuration(event.currentTarget.duration)}
                        onPlay={() => setPlaying(true)}
                        onPause={() => setPlaying(false)}
                        onEnded={() => setPlaying(false)}
                        onSeeked={(event) => {
                            const pending = pendingSeekRef.current;
                            if (pending === null) return;
                            pendingSeekRef.current = null;
                            if (Math.abs(event.currentTarget.currentTime - pending) > 0.005) event.currentTarget.currentTime = pending;
                        }}
                    />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums" style={{ color: canvasTheme.node.muted }}>
                    <div className="flex items-center gap-2">
                        <Button type="text" shape="circle" aria-label={playing ? "暂停" : "播放"} disabled={submitting || tooShort} icon={playing ? <Pause className="size-4" /> : <Play className="size-4" />} onClick={togglePlay} />
                        <span>{formatTime(currentTime)}</span>
                    </div>
                    <span>{formatTime(start)} - {formatTime(end)} · 选中 {(end - start).toFixed(2)} 秒</span>
                </div>

                {renderTrack()}

                <div className="flex items-center justify-end gap-2">
                    <Button disabled={submitting} onClick={onClose}>取消</Button>
                    <Button type="primary" loading={submitting} disabled={tooShort} onClick={() => void handleConfirm()}>确认截取</Button>
                </div>
            </div>
        </Modal>
    );

    function renderTrack() {
        const ranges: { start: number; end: number }[] = edit ? [...edit.ranges] : [{ start, end }];
        if (preview) ranges[preview.index] = preview;
        return (
            <div className={edit ? "flex select-none items-center gap-3.5" : "flex"}>
                <div className={edit ? "min-w-0 flex-1" : "min-w-0 flex-1 px-3.5"}>
                    <div ref={trackRef} className={`relative h-14 w-full touch-none rounded-lg ${edit ? "" : "border "}${edit?.disabled ? "pointer-events-none opacity-60" : ""}`} style={{ background: canvasTheme.node.fill, borderColor: edit ? undefined : canvasTheme.node.stroke }} onPointerDown={(event) => startDrag("playhead", event)}>
                        <div className={`flex h-full w-full overflow-hidden ${edit ? "rounded-lg" : "rounded-[7px]"}`}>
                            {frames.map((frame, index) => <img key={index} src={frame} alt="" draggable={false} className="h-full min-w-0 flex-1 object-cover" />)}
                        </div>
                        {!edit && <>
                            <div className="pointer-events-none absolute inset-y-0 left-0 rounded-l-[7px] bg-black/55" style={{ width: `${startPct}%` }} />
                            <div className="pointer-events-none absolute inset-y-0 right-0 rounded-r-[7px] bg-black/55" style={{ width: `${Math.max(0, 100 - endPct)}%` }} />
                        </>}
                        {(!edit || duration > 0) && ranges.map(({ start, end }, index) => {
                            if (edit && duration > 0 && start >= duration) return null;
                            const left = edit && duration ? clamp(start / duration * 100, 0, 100) : startPct;
                            const width = edit && duration ? clamp((end - start) / duration * 100, 0, 100 - left) : endPct - startPct;
                            return (
                                <div key={index} className={`group/clip absolute inset-y-0 flex cursor-grab items-center justify-center border-y-2 active:cursor-grabbing${edit ? " rounded-md" : ""}`}
                                    style={{ left: `${left}%`, width: `${width}%`, borderColor: token.colorPrimary }}
                                    onPointerDown={(event) => startDrag("move", event, false, index)}>
                                    {edit && !preview && !edit.disabled && (
                                        <button type="button" aria-label="删除片段" className="absolute bottom-full left-1/2 z-40 hidden -translate-x-1/2 cursor-pointer pb-1 group-hover/clip:block"
                                            onPointerDown={(event) => event.stopPropagation()} onClick={() => edit.change(index)}>
                                            <span className="grid size-4 place-items-center rounded-full border shadow-sm" style={{ background: canvasTheme.toolbar.panel, borderColor: canvasTheme.toolbar.border, color: canvasTheme.node.text }}><X className="size-3" /></span>
                                        </button>
                                    )}
                                    {width >= 10 && <span className="pointer-events-none rounded px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-white" style={{ background: "rgba(0, 0, 0, 0.68)" }}>{(end - start).toFixed(2)} s</span>}
                                    {(["start", "end"] as const).map((side) => (
                                        <button key={side} type="button" aria-label={side === "start" ? "截取开始时间" : "截取结束时间"}
                                            className={`absolute -inset-y-0.5 z-20 flex cursor-ew-resize items-center justify-center ${side === "start" ? "left-0 rounded-l-md" : "right-0 rounded-r-md"} ${edit ? "w-1/3 max-w-3.5" : side === "start" ? "w-3.5 -translate-x-full" : "w-3.5 translate-x-full"}`}
                                            style={{ background: token.colorPrimary }} onPointerDown={(event) => startDrag(side, event, false, index)}>
                                            <span className="h-5 w-0.5 rounded-full bg-white" />
                                        </button>
                                    ))}
                                </div>
                            );
                        })}
                        {!edit && <div className={`absolute inset-y-0 z-10 w-3 -translate-x-1/2 ${endPct - startPct < 10 ? "pointer-events-none" : "cursor-col-resize"}`} style={{ left: `${playheadPct}%` }} onPointerDown={(event) => startDrag("playhead", event, true)} />}
                        <div className="pointer-events-none absolute inset-y-0 z-30 w-0.5 -translate-x-1/2 bg-white shadow-[0_0_4px_rgba(0,0,0,0.7)]" style={{ left: `${playheadPct}%` }} />
                    </div>
                </div>
                {edit && <span className="shrink-0 whitespace-nowrap text-xs tabular-nums" style={{ color: canvasTheme.node.muted }}>{ranges.length}/5 个片段</span>}
            </div>
        );
    }
}

function formatTime(seconds: number) {
    const cs = Math.round(Math.max(0, seconds) * 100);
    return `${String(Math.floor(cs / 6000)).padStart(2, "0")}:${((cs % 6000) / 100).toFixed(2).padStart(5, "0")}`;
}

function clamp(value: number, min: number, max: number) {
    return Math.min(max, Math.max(min, value));
}
