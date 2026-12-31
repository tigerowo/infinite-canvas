import assert from "node:assert/strict";
import test from "node:test";
import axios from "axios";
import localforage from "localforage";
import { canvasProjects } from "@/lib/localforage-storage";
import { useUserStore } from "@/stores/use-user-store";
import { useCanvasStore } from "./use-canvas-store";

test("按需读取单个项目，不保存摘要或接收过期详情", async () => {
    const original = axios.defaults.adapter;
    const token = "canvas-test";
    const root = "/api/v1/canvas/projects";
    const calls: string[] = [];
    const updatedAt = "2026-01-01T00:00:00.000Z";
    const summaries = ["a", "b"].map(id => ({ id, title: id, createdAt: updatedAt, updatedAt, nodeCount: 0, connectionCount: 0 }));
    const detail = { id: "a", title: "a", createdAt: updatedAt, updatedAt, nodes: [], connections: [], chatSessions: [] };
    const store = useCanvasStore.getState();
    const previousToken = useUserStore.getState().token;
    try {
        useUserStore.setState({ token });
        axios.defaults.adapter = async config => {
            calls.push(config.method + " " + config.url);
            const data = config.url === root ? summaries : detail;
            return { config, status: 200, statusText: "OK", headers: {}, data: { code: 0, data } };
        };
        useCanvasStore.setState({ projects: summaries });
        assert.equal(store.openProject("b"), null);
        store.updateProject("b", { nodes: [] });
        assert.deepEqual(useCanvasStore.getState().projects, summaries);

        const [a, same] = await Promise.all([store.loadProject("a"), store.loadProject("a")]);
        assert.deepEqual(a, detail);
        assert.equal(a, same);
        assert.equal(await store.loadProject("a"), a);
        assert.deepEqual(calls, ["get " + root + "/a"]);

        useCanvasStore.setState({ projects: summaries });
        const late = store.loadProject("a");
        useCanvasStore.setState({ projects: [summaries[1]] });
        await assert.rejects(late, /画布已变更/);
        assert.equal(store.openProject("a"), null);
        useCanvasStore.setState({ projects: summaries });
        const stale = store.loadProject("a");
        useUserStore.setState({ token: "other" });
        await assert.rejects(stale, /登录状态已变化/);
        assert.equal(store.openProject("a"), null);
    } finally {
        axios.defaults.adapter = original;
        useUserStore.setState({ token: previousToken });
        useCanvasStore.setState({ projects: store.projects });
    }
});

test("批量导出按选择顺序读取 100 张画布，只更新一次列表", async () => {
    const store = useCanvasStore.getState();
    const getItem = canvasProjects.getItem;
    const entries = Array.from({ length: 100 }, (_, i) => ({
        id: String(i), title: String(i), createdAt: "1", updatedAt: "2", nodeCount: 0, connectionCount: 0, autoTitlePending: false, media: [],
    }));
    useCanvasStore.setState({ projects: entries });
    let updates = 0;
    const stop = useCanvasStore.subscribe((next, prev) => { if (next.projects !== prev.projects) updates++; });
    try {
        canvasProjects.getItem = async <T>() => ({ nodes: [], connections: [], chatSessions: [] }) as T;
        const loaded = await store.loadProjects([...entries].reverse());
        assert.deepEqual(loaded.map(p => p.id), entries.map(p => p.id).reverse());
        assert.deepEqual(useCanvasStore.getState().projects, [...loaded].reverse());
        assert.equal(updates, 1);
        await store.loadProjects(loaded);
        assert.equal(updates, 1);
    } finally {
        stop();
        canvasProjects.getItem = getItem;
        useCanvasStore.setState({ projects: store.projects });
    }
});

test("本地改名只改摘要，打开时按 ID 取正文，正文丢失时拒绝保存", async () => {
    const store = useCanvasStore.getState();
    const getItem = canvasProjects.getItem;
    const reads: string[] = [];
    const summaries = ["a", "b"].map(id => ({
        id, title: id, createdAt: "1", updatedAt: "2", nodeCount: 0, connectionCount: 0, autoTitlePending: true, media: [],
    }));
    try {
        canvasProjects.getItem = async <T>(id: string) => {
            reads.push(id);
            return id === "guest:a" ? { nodes: [], connections: [], chatSessions: [] } as T : null;
        };
        useCanvasStore.setState({ projects: summaries });
        await store.renameProject("a", "改名");
        assert.deepEqual(reads, []);
        const a = await store.loadProject("a");
        assert.equal(a.title, "改名");
        assert.equal(a.autoTitlePending, false);
        assert.equal(await store.loadProject("a"), a);
        assert.deepEqual(reads, ["guest:a"]);
        await assert.rejects(store.loadProject("b"), /本地画布内容缺失/);
        store.updateProject("b", { nodes: [] });
        assert.equal(useCanvasStore.getState().projects[1], summaries[1]);
        assert.deepEqual(reads, ["guest:a", "guest:b"]);
    } finally {
        canvasProjects.getItem = getItem;
        useCanvasStore.setState({ projects: store.projects });
    }
});

test("云端已删除节点时，列表改名不发送旧正文，也不把旧缓存标成最新版", async () => {
    const adapter = axios.defaults.adapter;
    const store = useCanvasStore.getState();
    const previousToken = useUserStore.getState().token;
    const cached = { id: "a", title: "本地", createdAt: "2025-01-01", updatedAt: "2025-01-01",
        nodeCount: 2, connectionCount: 1, autoTitlePending: false, media: [] };
    const current = { id: "a", title: "云端", createdAt: cached.createdAt, updatedAt: "2025-01-02",
        nodeCount: 0, connectionCount: 0, cached };
    const calls: string[] = [];
    const { setItem, removeItem } = localforage;
    const changes = new Map<string, unknown>();
    let stored: unknown;
    try {
        localforage.setItem = async <T>(key: string, value: T) => { changes.set(key, value); return value; };
        localforage.removeItem = async key => { changes.delete(key); };
        useUserStore.setState({ token: "account-a" });
        useCanvasStore.setState({ projects: [{ ...current, updatedAt: cached.updatedAt, nodeCount: 2, connectionCount: 1 }] });
        axios.defaults.adapter = async config => {
            calls.push(config.method + " " + config.url);
            const body = JSON.parse(config.data);
            stored = [...changes.values()];
            assert.deepEqual(Object.keys(body).sort(), ["title", "updatedAt"]);
            return { config, status: 200, statusText: "OK", headers: {}, data: { code: 0,
                data: { previous: current.updatedAt, updatedAt: body.updatedAt, nodeCount: 0, connectionCount: 0 } } };
        };
        await store.renameProject("a", "新标题");
        const next = useCanvasStore.getState().projects[0];
        assert.deepEqual(calls, ["post /api/v1/canvas/projects/a/rename"]);
        assert.equal(next.title, "新标题");
        assert.deepEqual(stored, [{ id: "a", title: "新标题", updatedAt: next.updatedAt }]);
        assert.equal(changes.size, 0);
        assert.ok("cached" in next && next.cached === cached && next.nodeCount === 0 && next.connectionCount === 0);
        assert.equal(cached.updatedAt, "2025-01-01");
    } finally {
        localforage.setItem = setItem;
        localforage.removeItem = removeItem;
        axios.defaults.adapter = adapter;
        useUserStore.setState({ token: previousToken });
        useCanvasStore.setState({ projects: store.projects });
    }
});

test("断网只允许打开本账号同版本缓存，不使用旧版或云端已拒绝的缓存", async () => {
    const adapter = axios.defaults.adapter;
    const store = useCanvasStore.getState();
    const previousToken = useUserStore.getState().token;
    const getItem = canvasProjects.getItem;
    const cached = { id: "a", title: "缓存", createdAt: "2025-01-01", updatedAt: "2025-01-02",
        nodeCount: 0, connectionCount: 0, autoTitlePending: false, media: [] };
    const entry = { id: cached.id, title: cached.title, createdAt: cached.createdAt, updatedAt: cached.updatedAt,
        nodeCount: 0, connectionCount: 0, cached };
    try {
        useUserStore.setState({ token: "account-a" });
        canvasProjects.getItem = async <T>() => ({ nodes: [], connections: [], chatSessions: [] } as T);
        axios.defaults.adapter = async () => { throw new Error("offline"); };
        useCanvasStore.setState({ projects: [entry] });
        assert.equal((await store.loadProject("a")).title, cached.title);
        useCanvasStore.setState({ projects: [{ ...entry, updatedAt: "2025-01-03" }] });
        await assert.rejects(store.loadProject("a"), /接口连接失败/);
        useCanvasStore.setState({ projects: [entry] });
        axios.defaults.adapter = async config => ({ config, status: 200, statusText: "OK", headers: {},
            data: { code: 1, msg: "画布不存在或已删除" } });
        await assert.rejects(store.loadProject("a"), /已删除/);
        assert.equal(store.openProject("a"), null);
    } finally {
        canvasProjects.getItem = getItem;
        axios.defaults.adapter = adapter;
        useUserStore.setState({ token: previousToken });
        useCanvasStore.setState({ projects: store.projects });
    }
});
