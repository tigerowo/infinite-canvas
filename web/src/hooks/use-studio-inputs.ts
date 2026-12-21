import { useEffect, useMemo } from "react";
import { nanoid } from "nanoid";
import { deleteStoredImages, uploadImage } from "@/services/image-storage";
import { deleteStoredMedia } from "@/services/file-storage";
import { watchCanvasHistory } from "@/services/api/canvas-tasks";
import { saveStudioInputs } from "@/services/api/generation-logs";

type Input = { storageKey?: string } | null | undefined;

export function useStudioInputs(token: string) {
    const studio = useMemo(() => {
        const session = "studio-" + nanoid();
        const groups = new Set<Input[]>(), seen = new Map<string, boolean | undefined>(), fresh = new Map<string, number>();
        const batches = new Map<number, Input[]>();
        let current = new Set<string>(), watch: AbortController | undefined, queue = Promise.resolve(true);
        let saved: string[] = [], elements: { client: string; held: string[] } | undefined;
        let version = 0, confirmed = true;
        function listen() {
            if (watch || !groups.size) return;
            watch = new AbortController();
            void watchCanvasHistory(token, session, watch.signal);
        }
        function sync(force = false, delay = 1000) {
            if (!token) return;
            const next = new Set<string>();
            for (const items of groups) for (const item of items) {
                const key = item?.storageKey;
                if (key && (seen.has(key) || /^server:[a-f0-9-]{36}$/.test(key))) next.add(key);
            }
            const closed = !groups.size;
            if (!force && !(closed && watch) && next.size === current.size && [...next].every(k => current.has(k))) return;
            current = next;
            if (confirmed && !elements && !closed && next.size && next.size === seen.size && [...next].every(k => seen.has(k))) return;
            confirmed = false;
            queue = queue.then(async ok => {
                if (current !== next) return ok;
                if (watch && (closed || !next.size && !fresh.size)) { watch.abort(); watch = undefined; }
                const removed = closed ? [] : [...seen.keys()].filter(k => !next.has(k) && !fresh.has(k));
                if (ok && !elements && !closed && !removed.length && [...next].every(k => seen.has(k))) return confirmed = true;
                for (const k of next) if (!seen.has(k)) seen.set(k, undefined);
                try {
                    const pending = elements;
                    const active = await saveStudioInputs(token, session, closed ? undefined : [...next], removed, pending);
                    if (elements === pending) elements = undefined;
                    if (closed) seen.clear();
                    for (const k of removed) seen.delete(k);
                    if (active?.length && current.size) listen();
                    const managed = active?.length ? new Set(active) : undefined;
                    for (const key of next) seen.set(key, managed?.has(key) ?? false);
                    if (current === next) confirmed = true;
                    return true;
                } catch {
                    if (!closed && current === next) setTimeout(() => {
                        if (groups.size && current === next) sync(true, Math.min(delay * 2, 30000));
                    }, delay);
                    return false;
                }
            });
        }
        function finish(item: Input) {
            const key = item?.storageKey, count = key && fresh.get(key);
            if (!key || !count) return;
            if (count > 1) fresh.set(key, count - 1);
            else fresh.delete(key);
            seen.set(key, true);
        }
        function discard(item: Input) { finish(item); sync(true); }
        return {
            discard, session, epoch: 0,
            uploaded<T extends { storageKey: string; studio?: string }>(file: T) {
                if (file.studio === session && groups.size) {
                    fresh.set(file.storageKey, (fresh.get(file.storageKey) || 0) + 1);
                    listen();
                }
                return file;
            },
            async image(file: Blob | string, name: string) {
                const image = this.uploaded(await uploadImage(file, { token, studio: session }));
                return { id: nanoid(), name, type: image.mimeType, dataUrl: image.url, storageKey: image.storageKey };
            },
            all<I extends Input, V extends Input, A extends Input>(images: Promise<I>[], videos: Promise<V>[] = [], audios: Promise<A>[] = []) {
                return Promise.all([Promise.all(images), videos.length ? Promise.all(videos) : [], audios.length ? Promise.all(audios) : []]).catch(error => {
                    for (const job of [...images, ...videos, ...audios]) void job.then(discard, () => {});
                    throw error;
                });
            },
            commit(epoch: number, mark: (n: number) => void, ...files: Input[]) {
                if (this.epoch !== epoch || !groups.size) { files.forEach(finish); sync(true); return false; }
                if (fresh.size) { batches.set(++version, files); mark(version); }
                return true;
            },
            remove(send: (inputs?: { session: string; held: string[] }) => Promise<unknown>) {
                if (confirmed || !current.size) return send();
                listen();
                const held = [...current], sent = send({ session, held });
                queue = Promise.all([queue, sent.catch(() => undefined)]).then(([ok]) => {
                    for (const key of held) if (!seen.has(key)) seen.set(key, undefined);
                    return ok;
                });
                return sent;
            },
            has: (key?: string) => !!key && current.has(key) && seen.get(key) !== false,
            removeFile(key: string, media = false) {
                let uses = 0;
                for (const items of groups) for (const item of items) {
                    if (item?.storageKey === key && ++uses > 1) return;
                }
                const cacheOnly = seen.get(key) === true;
                if (media) return deleteStoredMedia([key], cacheOnly);
                return deleteStoredImages([key], undefined, undefined, undefined, cacheOnly);
            },
            hold(items: Input[], committed?: number, list?: { references: Input[] }[]) {
                let changed = false;
                if (token && list) {
                    const refs = list.flatMap(item => item.references || []);
                    const held = refs.flatMap(file => file?.storageKey?.startsWith("server:") ? [file.storageKey] : []).sort();
                    if (held.length !== saved.length || held.some((k, i) => saved[i] !== k)) {
                        try {
                            const id = localStorage.getItem("studio-elements-id"), client = id || nanoid();
                            if (!id) localStorage.setItem("studio-elements-id", client);
                            elements = { client, held };
                        } catch { /* 禁用本地持久化时只保护当前页面。 */ }
                        saved = held;
                        changed = true;
                    }
                    if (refs.length) items = items.concat(refs);
                }
                if (groups.has(items)) items = items.slice();
                groups.add(items);
                if (committed !== undefined) for (const [id, files] of batches) {
                    if (id > committed) break;
                    files.forEach(finish);
                    batches.delete(id);
                    changed = true;
                }
                if (changed || items.length || current.size) sync(changed);
                return () => {
                    groups.delete(items);
                    const previous = current;
                    if (items.length || !groups.size && watch) queueMicrotask(() => { if (current === previous) sync(); });
                };
            },
        };
    }, [token]);
    useEffect(() => () => { studio.epoch++; }, [studio]);
    return studio;
}
