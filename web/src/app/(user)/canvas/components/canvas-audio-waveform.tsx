"use client";

import { useEffect, useRef, useState } from "react";

import { downloadRemoteMedia, resolveMediaUrl } from "@/services/file-storage";

const BAR_COUNT = 64;
const MAX_WAVEFORM_BYTES = 30 * 1024 * 1024;
const MAX_CONCURRENT = 2;
const MAX_CACHE_ENTRIES = 100;

const waveformCache = new Map<string, number[] | null>();
const pendingWaveforms = new Map<string, Promise<number[] | null>>();
const decodeQueue: Array<() => void> = [];
let activeDecodes = 0;

function enqueueDecode<T>(task: () => Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        const run = () => {
            activeDecodes += 1;
            void task().then(resolve, reject).finally(() => {
                activeDecodes -= 1;
                decodeQueue.shift()?.();
            });
        };
        if (activeDecodes < MAX_CONCURRENT) run();
        else decodeQueue.push(run);
    });
}

async function decodeAudioPeaks(src: string, storageKey?: string): Promise<number[] | null | undefined> {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    let blob: Blob;
    try {
        blob = await downloadRemoteMedia(await resolveMediaUrl(storageKey, src));
    } catch {
        return undefined;
    }
    if (blob.size > MAX_WAVEFORM_BYTES) return null;
    let audioCtx: AudioContext | undefined;
    try {
        audioCtx = new AudioCtx();
        const buffer = await audioCtx.decodeAudioData(await blob.arrayBuffer());
        const channels = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
        const length = channels[0]?.length || 0;
        if (!length) return null;
        const raw = Array.from({ length: BAR_COUNT }, (_, i) => {
            const start = Math.floor((i * length) / BAR_COUNT);
            const end = Math.min(length, Math.max(start + 1, Math.floor(((i + 1) * length) / BAR_COUNT)));
            let peak = 0;
            for (const ch of channels) {
                for (let j = start; j < end; j++) {
                    const abs = Math.abs(ch[j]);
                    if (abs > peak) peak = abs;
                }
            }
            return peak;
        });
        const maxPeak = Math.max(...raw, 0.01);
        return raw.map((peak) => Math.max(0.12, Math.min(1, peak / maxPeak)));
    } catch {
        return null;
    } finally {
        void audioCtx?.close().catch(() => {});
    }
}

function loadAudioWaveform(key: string, src: string, storageKey?: string): Promise<number[] | null> {
    const existing = pendingWaveforms.get(key);
    if (existing) return existing;
    const promise = enqueueDecode(() => decodeAudioPeaks(src, storageKey))
        .then((peaks) => {
            if (peaks !== undefined) {
                if (waveformCache.size >= MAX_CACHE_ENTRIES) {
                    const oldest = waveformCache.keys().next().value;
                    if (oldest !== undefined) waveformCache.delete(oldest);
                }
                waveformCache.set(key, peaks);
            }
            return peaks ?? null;
        })
        .finally(() => pendingWaveforms.delete(key));
    pendingWaveforms.set(key, promise);
    return promise;
}

export function useAudioWaveform(src?: string, storageKey?: string, bytes?: number) {
    const key = src ? `${storageKey || ""}:${src}` : "";
    const tooLarge = Boolean(bytes && bytes > MAX_WAVEFORM_BYTES);
    const [peaks, setPeaks] = useState<number[] | null | undefined>(() => (!key || tooLarge ? null : waveformCache.has(key) ? waveformCache.get(key) : undefined));

    useEffect(() => {
        if (!src || !key || tooLarge) return setPeaks(null);
        if (waveformCache.has(key)) return setPeaks(waveformCache.get(key));
        setPeaks(undefined);
        let cancelled = false;
        void loadAudioWaveform(key, src, storageKey).then((result) => {
            if (!cancelled) setPeaks(result);
        });
        return () => { cancelled = true; };
    }, [key, src, storageKey, tooLarge]);

    return peaks;
}

type AudioWaveformCanvasProps = {
    peaks: number[] | null | undefined;
    progressPct: number;
    rangePct?: [number, number];
    playedColor: string;
    unplayedColor: string;
    dimmedColor?: string;
    className?: string;
};

export function AudioWaveformCanvas({ peaks, progressPct, rangePct, playedColor, unplayedColor, dimmedColor, className }: AudioWaveformCanvasProps) {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const [size, setSize] = useState({ width: 0, height: 0 });

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas || typeof ResizeObserver === "undefined") return;
        const update = () => setSize({ width: canvas.clientWidth, height: canvas.clientHeight });
        update();
        const observer = new ResizeObserver(update);
        observer.observe(canvas);
        return () => observer.disconnect();
    }, []);

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas || size.width <= 0 || size.height <= 0) return;
        const dpr = window.devicePixelRatio || 1;
        const width = Math.round(size.width * dpr);
        const height = Math.round(size.height * dpr);
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, size.width, size.height);

        const fillRounded = (x: number, y: number, w: number, h: number, r: number) => {
            if (w <= 0 || h <= 0) return;
            if (typeof ctx.roundRect === "function") {
                ctx.beginPath();
                ctx.roundRect(x, y, w, h, r);
                ctx.fill();
            } else {
                ctx.fillRect(x, y, w, h);
            }
        };

        if (Array.isArray(peaks)) {
            const step = size.width / peaks.length;
            const barWidth = Math.max(1.5, Math.min(3.5, step * 0.56));
            const maxBarHeight = Math.max(4, size.height - 4);
            for (let i = 0; i < peaks.length; i++) {
                const pct = ((i + 0.5) / peaks.length) * 100;
                const inRange = !rangePct || (pct >= rangePct[0] && pct <= rangePct[1]);
                ctx.fillStyle = !inRange ? dimmedColor || unplayedColor : pct <= progressPct ? playedColor : unplayedColor;
                const barHeight = Math.max(3, peaks[i] * maxBarHeight);
                fillRounded(i * step + (step - barWidth) / 2, (size.height - barHeight) / 2, barWidth, barHeight, barWidth / 2);
            }
        } else if (peaks === undefined) {
            ctx.fillStyle = dimmedColor || unplayedColor;
            fillRounded(0, (size.height - 4) / 2, size.width, 4, 2);
        } else {
            const h = 6;
            const y = (size.height - h) / 2;
            const [s, e] = rangePct ?? [0, 100];
            const sX = (Math.min(100, Math.max(0, s)) / 100) * size.width;
            const eX = (Math.min(100, Math.max(0, e)) / 100) * size.width;
            const pX = (Math.min(100, Math.max(0, progressPct)) / 100) * size.width;
            ctx.fillStyle = rangePct ? dimmedColor || unplayedColor : unplayedColor;
            fillRounded(0, y, size.width, h, 3);
            if (rangePct && eX > sX) {
                ctx.fillStyle = unplayedColor;
                fillRounded(sX, y, eX - sX, h, 3);
            }
            if (pX > sX) {
                ctx.fillStyle = playedColor;
                fillRounded(sX, y, Math.min(eX, pX) - sX, h, 3);
            }
        }
    }, [dimmedColor, peaks, playedColor, progressPct, rangePct, size.height, size.width, unplayedColor]);

    return <canvas ref={canvasRef} className={className || "block h-full w-full"} />;
}
