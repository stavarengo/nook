// App logs live on disk: they survive a restart and an archive, `nook logs` reads them, and their size and age are
// bounded. Warnings from the server's own code reach the JSON log, and a stored file that cannot be read says so.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { AppLogStore, recentAppLogs } from "../../dist/platform/apps/logs.js";
import { dataPaths } from "../../dist/platform/data-dir.js";
import { signInBrowser, signInToApp } from "../platform/accounts-helpers.ts";
import { OWNER_PASSWORD } from "../platform/helpers.ts";
import { API, Browser, adminToken, deploy, makeApp, makeTempDir, mutate, nook, startServer, type Running } from "./helpers.ts";

function diaryServer(): string {
    return `import { app, mutation, query, string, table } from "nook/server";

export default app({
  name: "Diary",
  schema: { entries: table({ text: string() }) },
  queries: {
    count: query(async (ctx) => (await ctx.db.entries.withIndex("by_creation").collect()).length)
  },
  mutations: {
    write: mutation(async (ctx, text: string) => {
      await ctx.db.entries.insert({ text });
      ctx.log.info("wrote an entry", { text });
      return text;
    })
  }
});
`;
}

const started: Running[] = [];
after(async () => {
    await Promise.all(started.map((server) => server.kill("SIGKILL")));
});

async function start(dataDir: string): Promise<Running> {
    const server = await startServer(dataDir);
    started.push(server);
    return server;
}

type Entry = { level: string; message: string; data?: { text?: string } };

async function logsOf(appId: string, port: number, token: string): Promise<Entry[]> {
    const run = await nook(["logs", appId, "--api", API], { port, token });
    assert.equal(run.code, 0, run.stderr);
    return JSON.parse(run.stdout) as Entry[];
}

test("app logs survive a restart and an archive, and nook logs reads them from disk", { timeout: 180_000 }, async () => {
    const dataDir = join(makeTempDir("logs-"), "data");
    let server = await start(dataDir);
    const token = await adminToken(dataDir, server.port);
    const diary = await deploy(makeApp(diaryServer()), { port: server.port, token });
    const socket = await new Browser(server.port, diary.url).connect();
    for (const [index, text] of ["first", "second", "third"].entries()) {
        assert.equal((await mutate(socket, index + 1, "write", text)).op, "mutation.result");
    }
    await socket.close();
    const written = (entries: Entry[]) => entries.filter((entry) => entry.message === "wrote an entry").map((entry) => entry.data?.text);
    assert.deepEqual(written(await logsOf(diary.appId, server.port, token)), ["first", "second", "third"]);
    assert.ok(readdirSync(join(dataPaths(dataDir).logs, diary.appId)).some((name) => name.endsWith(".jsonl")));

    await server.kill();
    server = await start(dataDir);
    assert.deepEqual(written(await logsOf(diary.appId, server.port, token)), ["first", "second", "third"], "read back from disk after the restart");

    const archived = await nook(["apps", "archive", diary.appId, "--api", API], { port: server.port, token });
    assert.equal(archived.code, 0, archived.stderr);
    assert.deepEqual(written(recentAppLogs(dataPaths(dataDir).logs, diary.appId) as Entry[]), ["first", "second", "third"], "an archived app's logs stay readable for the console");
    await server.kill();
});

test("a stored file whose bytes are damaged answers a clear, non-retryable error, and the warning reaches the JSON log", { timeout: 120_000 }, async () => {
    const dataDir = join(makeTempDir("damaged-"), "data");
    const server = await start(dataDir);
    const token = await adminToken(dataDir, server.port);
    const diary = await deploy(makeApp(diaryServer()), { port: server.port, token });
    const signedIn = await signInToApp(server.port, await signInBrowser(server.port, "robin", OWNER_PASSWORD), diary.url);
    const browser = new Browser(server.port, diary.url);
    const authorization = `Bearer ${signedIn.id_token}`;
    const upload = await browser.fetch("/storage", { method: "POST", headers: { "content-type": "text/plain", authorization }, body: "precious bytes" });
    assert.equal(upload.status, 201, upload.text);
    const key = (JSON.parse(upload.text) as { key: string }).key;

    const objects = join(dataPaths(dataDir).files, "objects");
    const file = readdirSync(objects, { recursive: true, withFileTypes: true }).find((entry) => entry.isFile())!;
    const path = join(file.parentPath, file.name);
    const raw = readFileSync(path);
    raw[raw.length - 1] ^= 0xff;
    writeFileSync(path, raw);

    const download = await browser.fetch(`/storage/${key}`, { headers: { authorization } });
    assert.equal(download.status, 500, download.text);
    const error = (JSON.parse(download.text) as { error: { code: string; message: string } }).error;
    assert.equal(error.code, "damaged");
    assert.match(error.message, /damaged, so it cannot be read, and retrying will not help/);
    const warning = server.logs().find((line) => line.level === "warn" && line.msg === "warning");
    assert.ok(warning, server.stdout());
    assert.match(String(warning.detail), /is unreadable: Corrupt disk storage object: body checksum mismatch/);
    await server.kill();
});

test("each app's log on disk stays within its size and age bounds", () => {
    const root = makeTempDir("log-bounds-");
    let now = Date.parse("2026-06-01T00:00:00Z");
    const bounds = { segmentBytes: 1000, segments: 3, maxAgeMs: 10 * 86_400_000, entryBytes: 300 };
    const store = new AppLogStore(root, bounds, () => now);
    const at = () => new Date(now).toISOString();
    for (let n = 0; n < 200; n += 1) {
        store.append("app_a", { at: at(), level: "info", message: `entry ${n}`, data: { n } });
    }
    store.append("app_a", { at: at(), level: "warn", message: "big", data: "x".repeat(5000) });
    const dir = join(root, "app_a");
    const bytes = readdirSync(dir).reduce((total, name) => total + statSync(join(dir, name)).size, 0);
    assert.ok(readdirSync(dir).length <= bounds.segments + 1, `segments ${readdirSync(dir).join(", ")}`);
    assert.ok(bytes <= (bounds.segments + 1) * bounds.segmentBytes, `${bytes} bytes kept`);
    const recent = recentAppLogs(root, "app_a", { limit: 5, now });
    assert.deepEqual(recent.map((entry) => entry.message), ["entry 196", "entry 197", "entry 198", "entry 199", "big"]);
    assert.match(String(recent.at(-1)!.data), /longer than the 300 kept per entry/);

    store.close();

    // An app that logged a full set of segments eleven days ago: they are within the count bound, but too old to keep or read.
    const quiet = new AppLogStore(root, bounds, () => now);
    for (let n = 0; n < 25; n += 1) {
        quiet.append("app_quiet", { at: at(), level: "info", message: `old ${n}`, data: { n } });
    }
    quiet.close();
    const quietDir = join(root, "app_quiet");
    assert.equal(readdirSync(quietDir).length, bounds.segments);
    const old = (now - 1000) / 1000;
    for (const name of readdirSync(quietDir)) utimesSync(join(quietDir, name), old, old);
    now += 11 * 86_400_000;
    assert.deepEqual(recentAppLogs(root, "app_quiet", { now, maxAgeMs: bounds.maxAgeMs }), []);
    const restarted = new AppLogStore(root, bounds, () => now);
    restarted.append("app_quiet", { at: at(), level: "info", message: "later", data: null });
    restarted.close();
    assert.deepEqual(recentAppLogs(root, "app_quiet", { now, maxAgeMs: bounds.maxAgeMs }).map((entry) => entry.message), ["later"]);
    assert.equal(readdirSync(quietDir).length, 1, `old segments left: ${readdirSync(quietDir).join(", ")}`);
    assert.ok(!existsSync(join(root, "app_b")));
});
