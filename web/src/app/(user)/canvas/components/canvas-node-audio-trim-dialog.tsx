"use client";

import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { App, Button, Modal, theme } from "antd";
import { Pause, Play } from "lucide-react";

import { canvasThemes } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";
import { AudioWaveformCanvas, useAudioWaveform } from "./canvas-audio-waveform";

type CanvasNodeAudioTrimDialogProps = {
    src: string;
    storageKey?: string;
    bytes?: number;
    prepare?: (duration: number, signal: AbortSignal) => Promise<{ blob: Blob; duration?: number } | string | undefined>;
    onClose: () => void;
    onConfirm: (trim: { start: number; end?: number }, source?: Blob) => Promise<boolean> | boolean;
};

type DragMode = "start" | "end" | "move" | "playhead";

const MIN_SECONDS = 0.5;

export function CanvasNodeAudioTrimDialog({ src, storageKey, bytes, prepare, onClose, onConfirm }: CanvasNodeAudioTrimDialogProps) {
    const { message } = App.useApp();
    const { token } = theme.useToken();
    const canvasTheme = canvasThemes[useThemeStore((state) => state.theme)];
    const peaks = useAudioWaveform(src, storageKey, bytes);

    const audioRef = useRef<HTMLAudioElement | null>(null);
    const trackRef = useRef<HTMLDivElement | null>(null);
    const sourceRef = useRef<Blob | undefined>(undefined);
    const prepareRef = useRef(prepare);
    prepareRef.current = prepare;
    const dragCleanupRef = useRef<(() => void) | null>(null);
    const mountedRef = useRef(true);
    const metaRef = useRef({ duration: 0, start: 0, end: 0 });

    const [duration, setDuration] = useState(0);
    const [[start, end], setRange] = useState<[number, number]>([0, 0]);
    const [currentTime, setCurrentTime] = useState(0);
    const [playing, setPlaying] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [audioSrc, setAudioSrc] = useState(src);
    const [retry, setRetry] = useState(false);

    const tooShort = duration < MIN_SECONDS || Math.round((end - start) * 100) < 50;
    const startPct = duration > 0 ? (start / duration) * 100 : 0;
    const endPct = duration > 0 ? (end / duration) * 100 : 100;
    const playheadPct = duration > 0 ? clamp((currentTime / duration) * 100, 0, 100) : 0;

    const initDuration = (d: number) => {
        if (Number.isFinite(d) && d > 0 && metaRef.current.duration <= 0) { metaRef.current = { duration: d, start: 0, end: d }; setDuration(d); setRange([0, d]); }
    };
    const seekAudio = (time: number) => {
        const clamped = clamp(time, 0, Math.max(0, metaRef.current.duration - 0.001));
        setCurrentTime(clamped);
        if (audioRef.current) audioRef.current.currentTime = clamped;
    };

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            dragCleanupRef.current?.();
        };
    }, []);
    const needsPrepare = Boolean(prepare);
    useEffect(() => {
        const audio = audioRef.current;
        if (!needsPrepare || retry || !audio) return;
        const controller = new AbortController();
        let url = "";
        void (async () => {
            if (audio.readyState < 1) await new Promise((r) => {
                audio.addEventListener("loadedmetadata", r, { once: true, signal: controller.signal });
                audio.addEventListener("error", r, { once: true, signal: controller.signal });
                controller.signal.addEventListener("abort", r, { once: true });
            });
            if (controller.signal.aborted || audio.error) return;
            const result = await prepareRef.current?.(audio.duration, controller.signal);
            if (controller.signal.aborted) return;
            if (!result || typeof result === "string") return setRetry(true);
            sourceRef.current = result.blob;
            if (result.duration !== undefined) return initDuration(result.duration);
            setAudioSrc((url = URL.createObjectURL(result.blob)));
        })();
        return () => { controller.abort(); if (url) URL.revokeObjectURL(url); };
    }, [needsPrepare, retry]);

    useEffect(() => {
        if (!playing) return;
        let frame = 0;
        const tick = () => {
            const audio = audioRef.current;
            if (!audio) return;
            const stopAt = metaRef.current.end;
            if (audio.currentTime >= stopAt) { audio.pause(); audio.currentTime = stopAt; setCurrentTime(stopAt); return; }
            setCurrentTime(audio.currentTime);
            frame = requestAnimationFrame(tick);
        };
        frame = requestAnimationFrame(tick);
        return () => cancelAnimationFrame(frame);
    }, [playing]);

    const togglePlay = useCallback(() => {
        const audio = audioRef.current;
        const { duration: total, start: s, end: e } = metaRef.current;
        if (!audio || submitting || total < MIN_SECONDS || Math.round((e - s) * 100) < 50) return;
        if (!audio.paused) return audio.pause();
        if (audio.ended || audio.currentTime < s || audio.currentTime >= e - 0.02) { audio.currentTime = s; setCurrentTime(s); }
        void audio.play().catch((error) => { if (error?.name !== "AbortError") message.error("音频试听失败"); });
    }, [message, submitting]);

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.code !== "Space") return;
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) togglePlay();
        };
        window.addEventListener("keydown", onKeyDown, true);
        return () => window.removeEventListener("keydown", onKeyDown, true);
    }, [togglePlay]);

    const startDrag = (mode: DragMode, event: ReactPointerEvent, relative = false) => {
        const { duration: total, start: originStart, end: originEnd } = metaRef.current;
        const rect = trackRef.current?.getBoundingClientRect();
        if (event.button !== 0 || submitting || total < MIN_SECONDS || !rect?.width) return;
        event.preventDefault();
        event.stopPropagation();
        audioRef.current?.pause();
        dragCleanupRef.current?.();

        const originX = event.clientX;
        const originTime = clamp(audioRef.current?.currentTime ?? currentTime, originStart, originEnd);
        let moved = false;
        const timeAt = (x: number) => clamp(((x - rect.left) / rect.width) * total, 0, total);
        if (mode === "playhead" && !relative) seekAudio(clamp(timeAt(originX), originStart, originEnd));

        const onMove = (moveEvent: PointerEvent) => {
            const delta = ((moveEvent.clientX - originX) / rect.width) * total;
            if (mode === "start") {
                const next = clamp(originStart + delta, 0, originEnd - MIN_SECONDS);
                metaRef.current.start = next; setRange([next, originEnd]); seekAudio(next);
            } else if (mode === "end") {
                const next = clamp(originEnd + delta, originStart + MIN_SECONDS, total);
                metaRef.current.end = next; setRange([originStart, next]); seekAudio(next);
            } else if (mode === "move") {
                if (!moved && Math.abs(moveEvent.clientX - originX) < 3) return;
                moved = true;
                const span = originEnd - originStart;
                const nextStart = clamp(originStart + delta, 0, Math.max(0, total - span));
                const nextEnd = Math.min(total, nextStart + span);
                metaRef.current.start = nextStart; metaRef.current.end = nextEnd;
                setRange([nextStart, nextEnd]); seekAudio(nextStart);
            } else seekAudio(clamp(relative ? originTime + delta : timeAt(moveEvent.clientX), originStart, originEnd));
        };

        const cleanup = () => { window.removeEventListener("pointermove", onMove); window.removeEventListener("pointerup", onUp); window.removeEventListener("pointercancel", onUp); dragCleanupRef.current = null; };
        const onUp = (upEvent: PointerEvent) => {
            if (mode === "move" && !moved) seekAudio(clamp(timeAt(upEvent.clientX), originStart, originEnd));
            cleanup();
            if (upEvent.type === "pointerup" && (mode === "start" || (mode === "move" && moved))) {
                audioRef.current?.pause();
                seekAudio(metaRef.current.start);
                togglePlay();
            }
        };
        dragCleanupRef.current = cleanup;
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
    };

    const handleConfirm = async () => {
        if (retry) return setRetry(false);
        if (tooShort || submitting) return;
        audioRef.current?.pause();
        setSubmitting(true);
        try { if ((await onConfirm(duration - end <= Number.EPSILON * duration ? { start } : { start, end }, sourceRef.current)) && mountedRef.current) onClose(); } finally { if (mountedRef.current) setSubmitting(false); }
    };

    return (
        <Modal className="!outline-none [&_*]:!outline-none" title="截取音频" open width={480} centered destroyOnHidden closable={!submitting} mask={{ closable: !submitting }} footer={null} onCancel={() => { if (!submitting) onClose(); }} modalRender={(content) => <div className="select-none" data-canvas-no-zoom>{content}</div>}>
            <audio ref={audioRef} src={audioSrc} preload="metadata" onDurationChange={(e) => { if (!needsPrepare || audioSrc !== src) initDuration(e.currentTarget.duration); }} onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)} onError={() => message.error("音频加载失败")} />
            <div className="space-y-4 pt-2">
                <div className="px-3.5">
                    <div ref={trackRef} className="relative h-16 w-full touch-none rounded-lg border py-2" style={{ background: canvasTheme.node.fill, borderColor: canvasTheme.node.stroke }} onPointerDown={(event) => startDrag("playhead", event)}>
                        <AudioWaveformCanvas peaks={peaks} progressPct={playheadPct} rangePct={[startPct, endPct]} playedColor={canvasTheme.node.activeStroke} unplayedColor={canvasTheme.node.muted} dimmedColor={canvasTheme.node.faint} />
                        <div className="pointer-events-none absolute inset-y-0 left-0 rounded-l-[7px] bg-black/45" style={{ width: `${startPct}%` }} />
                        <div className="pointer-events-none absolute inset-y-0 right-0 rounded-r-[7px] bg-black/45" style={{ width: `${Math.max(0, 100 - endPct)}%` }} />
                        <div className="absolute inset-y-0 flex cursor-grab items-center justify-center border-y-2 active:cursor-grabbing" style={{ left: `${startPct}%`, width: `${Math.max(0, endPct - startPct)}%`, borderColor: token.colorPrimary }} onPointerDown={(event) => startDrag("move", event)}>
                            <button type="button" aria-label="截取开始时间" className="absolute -inset-y-0.5 -left-3.5 z-20 flex w-3.5 cursor-ew-resize items-center justify-center rounded-l-md" style={{ background: token.colorPrimary }} onPointerDown={(event) => startDrag("start", event)}>
                                <span className="h-5 w-0.5 rounded-full bg-white" />
                            </button>
                            {endPct - startPct >= 10 ? <span className="pointer-events-none rounded px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-white" style={{ background: "rgba(0, 0, 0, 0.72)" }}>{(end - start).toFixed(2)} s</span> : null}
                            <button type="button" aria-label="截取结束时间" className="absolute -inset-y-0.5 -right-3.5 z-20 flex w-3.5 cursor-ew-resize items-center justify-center rounded-r-md" style={{ background: token.colorPrimary }} onPointerDown={(event) => startDrag("end", event)}>
                                <span className="h-5 w-0.5 rounded-full bg-white" />
                            </button>
                        </div>
                        <div className={`absolute inset-y-0 z-10 w-3 -translate-x-1/2 ${endPct - startPct < 10 ? "pointer-events-none" : "cursor-col-resize"}`} style={{ left: `${playheadPct}%` }} onPointerDown={(event) => startDrag("playhead", event, true)} />
                        <div className="pointer-events-none absolute inset-y-0 z-30 w-0.5 -translate-x-1/2" style={{ left: `${playheadPct}%`, background: token.colorError }} />
                    </div>
                </div>

                <div className="flex items-center justify-between px-1 text-xs tabular-nums" style={{ color: canvasTheme.node.muted }}>
                    <span>{formatTime(start)}</span>
                    <Button type="text" shape="circle" aria-label={playing ? "暂停" : "播放"} disabled={submitting || tooShort} icon={playing ? <Pause className="size-4" /> : <Play className="size-4" />} onClick={togglePlay} />
                    <span>{formatTime(end)}</span>
                </div>

                <div className="flex items-center justify-end gap-2">
                    <Button disabled={submitting} onClick={onClose}>取消</Button>
                    <Button type="primary" loading={submitting} disabled={tooShort && !retry} onClick={() => void handleConfirm()}>{retry ? "重新校验" : "确认截取"}</Button>
                </div>
            </div>
        </Modal>
    );
}

function formatTime(seconds: number) {
    const cs = Math.round(Math.max(0, seconds) * 100);
    return `${String(Math.floor(cs / 6000)).padStart(2, "0")}:${((cs % 6000) / 100).toFixed(2).padStart(5, "0")}`;
}

function clamp(value: number, min: number, max: number) {
    return Math.min(max, Math.max(min, value));
}
