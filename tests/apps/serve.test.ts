// Deployed apps on a real `nook serve`, driven by the real CLI and by a browser-shaped client.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { issueCredential } from "../../dist/platform/credentials.js";
import { dataPaths } from "../../dist/platform/data-dir.js";
import { openPlatformDatabase } from "../../dist/platform/sqlite-stores.js";
import { passwordFile, waitFor } from "../platform/helpers.ts";
import {
    API,
    Browser,
    adminToken,
    deploy,
    makeApp,
    makeTempDir,
    mutate,
    nook,
    notesServer,
    op,
    send,
    startServer,
    subscribe,
    tasksServer,
    writeFiles,
    type Deployed,
    type Running
} from "./helpers.ts";

const dataDir = join(makeTempDir("apps-"), "data");
// The browser below uploads as a guest, which the server refuses by default.
const settings = { env: { NOOK_ALLOW_GUEST_UPLOADS: "true", NOOK_LIMIT_ACTION_WORKERS: "1" } };
let server: Running;
let token: string;
let notesDir: string;
let tasksDir: string;
let notes: Deployed;
let tasks: Deployed;
let uploadedKey: string;
let notesBrowser: Browser;

function json(text: string): Record<string, unknown> {
    return JSON.parse(text) as Record<string, unknown>;
}

before(async () => {
    server = await startServer(dataDir, settings);
    token = await adminToken(dataDir, server.port);
});

after(async () => {
    await server?.kill();
});

test("nook deploy puts two apps on the server, and both answer on their own hostnames at once with separate data", { timeout: 120_000 }, async () => {
    notesDir = makeApp(notesServer(), { ".env.nook.server": "SECRET=first\n" });
    tasksDir = makeApp(tasksServer());
    [notes, tasks] = await Promise.all([deploy(notesDir, { port: server.port, token }), deploy(tasksDir, { port: server.port, token })]);
    assert.equal(notes.url, "https://notes-nook.example.test");
    assert.equal(tasks.url, "https://tasks-nook.example.test");
    assert.notEqual(notes.appId, tasks.appId);
    assert.deepEqual(json(readFileSync(join(notesDir, "nook.json"), "utf8")), { appId: notes.appId });

    notesBrowser = new Browser(server.port, notes.url);
    const tasksBrowser = new Browser(server.port, tasks.url);
    const [notesSocket, tasksSocket] = await Promise.all([notesBrowser.connect(), tasksBrowser.connect()]);
    const [addedNote, addedTask] = await Promise.all([mutate(notesSocket, 1, "add", "first note"), mutate(tasksSocket, 1, "add", "first task")]);
    assert.equal(addedNote.result, "first note");
    assert.equal(addedTask.result, "first task");
    assert.deepEqual(await subscribe(notesSocket, 2, "list"), ["first note"]);
    assert.deepEqual(await subscribe(tasksSocket, 2, "list"), ["first task"]);
    tasksSocket.send({ id: 3, op: "query.subscribe", name: "secret", args: [] });
    assert.match(String((await tasksSocket.take(op("error", 3))).error), /Unknown query: secret/);
    await Promise.all([notesSocket.close(), tasksSocket.close()]);

    const unknown = await send(server.port, "missing-nook.example.test", "/");
    assert.equal(unknown.status, 404);
});

test("a browser loads the page, subscribes over a WebSocket with an https Origin, writes, sees the update, and uploads and downloads a file", { timeout: 60_000 }, async () => {
    const browser = new Browser(server.port, notes.url);
    const page = await browser.open("/?nook_guest=bob");
    assert.equal(page.status, 200);
    assert.equal(page.headers["content-security-policy"], "object-src 'none'; base-uri 'none'; frame-ancestors 'self'");
    assert.equal(page.headers["x-content-type-options"], "nosniff");
    assert.match(String(page.headers["set-cookie"]), /^__Host-nook_guest_[0-9a-f]+=.*; Secure$/);
    const bootstrap = JSON.parse(/window\.__NOOK_AUTH__ = (.*);<\/script>/.exec(page.text)![1]) as { allowGuestOverride: boolean; authBaseUrl: string; session: { auth: { userId: string } } };
    assert.equal(bootstrap.allowGuestOverride, false);
    assert.equal(bootstrap.authBaseUrl, API);
    assert.match(bootstrap.session.auth.userId, /^guest:/);
    assert.notEqual(bootstrap.session.auth.userId, "guest:bob");
    const session = await browser.fetch("/__nook/auth/session", { method: "POST" });
    assert.equal(session.status, 200);
    assert.equal((json(session.text).auth as { userId: string }).userId, bootstrap.session.auth.userId);
    const client = await browser.fetch(`/client.js`);
    assert.equal(client.status, 200);

    const socket = await browser.connect();
    assert.deepEqual(await subscribe(socket, 1, "list"), ["first note"]);
    const written = await mutate(socket, 2, "add", "from the browser");
    assert.equal(written.ok, true);
    const update = await socket.take((frame) => frame.op === "query.result" && frame.invalidation === true);
    assert.deepEqual(update.data, ["first note", "from the browser"]);
    assert.equal(await subscribe(socket, 3, "secret"), "first");
    await socket.close();

    const upload = await browser.fetch("/storage", { method: "POST", headers: { "content-type": "text/plain" }, body: "file bytes" });
    assert.equal(upload.status, 201, upload.text);
    const stored = json(upload.text) as { key: string; url: string };
    assert.equal(stored.url, `${notes.url}/storage/${stored.key}`);
    uploadedKey = stored.key;
    const download = await browser.fetch(`/storage/${stored.key}`);
    assert.equal(download.status, 200);
    assert.equal(download.text, "file bytes");
    assert.equal(download.headers["content-disposition"], undefined);
    const svg = json((await browser.fetch("/storage", { method: "POST", headers: { "content-type": "image/svg+xml" }, body: "<svg xmlns=\"http://www.w3.org/2000/svg\"/>" })).text) as { key: string };
    const svgDownload = await browser.fetch(`/storage/${svg.key}`);
    assert.equal(svgDownload.headers["content-type"], "image/svg+xml");
    assert.equal(svgDownload.headers["content-disposition"], "attachment");
    assert.equal(svgDownload.headers["content-security-policy"], "default-src 'none'; sandbox");
    notesBrowser = browser;

    const foreign = await send(server.port, new URL(notes.url).host, "/__nook/auth/session", { method: "POST", headers: { cookie: browser.cookie, origin: "https://tasks-nook.example.test", "sec-fetch-site": "same-site" } });
    assert.equal(foreign.status, 403);
    const broken = await browser.fetch("/api/broken");
    assert.equal(broken.status, 500);
    assert.deepEqual(json(broken.text), { error: "Internal server error." });
    assert.ok(server.logs().some((line) => line.msg === "app request failed" && JSON.stringify(line.error).includes("endpoint exploded")));
});

test("a redeploy keeps the data, the app id and the server env; dropping a populated table needs the confirmation the CLI sends", { timeout: 120_000 }, async () => {
    writeFiles(notesDir, { "server/index.ts": notesServer({ extra: "archive: table({ text: string() })" }) });
    rmSync(join(notesDir, ".env.nook.server"));
    const open = await notesBrowser.connect();
    const redeployed = await deploy(notesDir, { port: server.port, token });
    assert.deepEqual(await open.take(op("refresh")), { op: "refresh" });
    await open.close();
    assert.equal(redeployed.appId, notes.appId);
    assert.notEqual(redeployed.artifactHash, notes.artifactHash);
    const socket = await notesBrowser.connect();
    assert.deepEqual(await subscribe(socket, 1, "list"), ["first note", "from the browser"]);
    assert.equal(await subscribe(socket, 2, "secret"), "first");
    await socket.close();

    writeFiles(tasksDir, { "server/index.ts": tasksServer().replace("tasks: table({ title: string() })", "todo: table({ title: string() })").replaceAll("ctx.db.tasks", "ctx.db.todo") });
    const refused = await nook(["deploy", tasksDir, "--api", API], { port: server.port, token, cwd: tasksDir });
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /HTTP 409.*Affected tables: tasks: 1 rows/s);
    const database = openPlatformDatabase(dataPaths(dataDir));
    const record = database.platform.getApp(tasks.appId)!;
    database.close();
    assert.deepEqual([record.intendedVersion, record.activeVersion], [null, tasks.artifactHash]);
    const tasksSocket = await new Browser(server.port, tasks.url).connect();
    assert.deepEqual(await subscribe(tasksSocket, 1, "list"), ["first task"]);
    await tasksSocket.close();
    const confirmed = await nook(["deploy", tasksDir, "--api", API, "--delete-table", "tasks=1"], { port: server.port, token, cwd: tasksDir });
    assert.equal(confirmed.code, 0, confirmed.stderr);
    const after = await new Browser(server.port, tasks.url).connect();
    assert.deepEqual(await subscribe(after, 1, "list"), []);
    await after.close();
});

test("inspection, logs, database listing and export work with the owner's credential and are refused without one, with a member's, and with another app's", { timeout: 120_000 }, async () => {
    const run = (args: string[], withToken?: string) => nook(args, { port: server.port, token: withToken, cwd: notesDir });
    const manifest = await run(["inspect", notes.appId, "--api", API, "--json"], token);
    assert.equal(manifest.code, 0, manifest.stderr);
    const parsed = json(manifest.stdout);
    assert.equal(parsed.appId, notes.appId);
    assert.equal(parsed.inspectPolicy, "private");
    assert.equal(parsed.url, notes.url);
    assert.match(String(parsed.artifactHash), /^sha256:/);
    const logs = await run(["logs", notes.appId, "--api", API], token);
    assert.equal(logs.code, 0, logs.stderr);
    assert.ok(Array.isArray(JSON.parse(logs.stdout)));
    const tables = await run(["db", "list", notes.appId, "--api", API], token);
    assert.equal(tables.code, 0, tables.stderr);
    assert.deepEqual(json(tables.stdout).counts, { archive: 0, notes: 2 });
    const exported = await run(["db", "export", notes.appId, "--api", API, "--out", "export.json"], token);
    assert.equal(exported.code, 0, exported.stderr);
    assert.match(exported.stdout, /Exported 2 rows across 2 tables/);
    assert.ok(existsSync(join(notesDir, "export.json")));
    // Only the limits the server enforces, and no daily caps.
    const usage = await run(["inspect", notes.appId, "--api", API, "--usage"], token);
    assert.equal(usage.code, 0, usage.stderr);
    assert.match(usage.stdout, /^Stored rows: {2}2 of 1000000\nStored bytes: \d+ of 1073741824\nRequests: {5}\d+ on \d{4}-\d\d-\d\d \(UTC\), since the app last started\nMutations: {4}\d+ on \d{4}-\d\d-\d\d \(UTC\), since the app last started\n$/);

    const host = new URL(notes.url).host;
    const signedOut = await run(["inspect", notes.appId, "--api", API]);
    assert.equal(signedOut.code, 1);
    assert.match(signedOut.stderr, /HTTP 401: This needs an owner's credential: a CLI sign-in or a token\. Run nook auth login --api https:\/\/nook\.example\.test\./);
    // Signing in again cannot help while NOOK_TOKEN is set, because the CLI sends it instead.
    const refused = await run(["inspect", notes.appId, "--api", API], `nook_personal_${"0".repeat(43)}`);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /HTTP 401: The server refused this credential: it is unknown, revoked or expired\. The CLI sent NOOK_TOKEN, which it uses instead of any sign-in\./);
    assert.equal((await send(server.port, host, "/__nook/manifest")).status, 401);
    assert.equal((await send(server.port, host, "/__nook/db")).status, 401);

    const accountRun = await nook(["admin", "account", "create", "--login", "member", "--role", "member", "--password-file", passwordFile(makeTempDir("member-")), "--data-dir", dataDir], { port: server.port });
    assert.equal(accountRun.code, 0, accountRun.stderr);
    const database = openPlatformDatabase(dataPaths(dataDir));
    const member = database.identity.findAccountByLogin("member")!;
    const memberToken = issueCredential(database.platform, { ownerId: member.id, kind: "personal", name: "member" }).token;
    database.close();
    const asMember = await run(["inspect", notes.appId, "--api", API], memberToken);
    assert.equal(asMember.code, 1);
    assert.match(asMember.stderr, /403/);
    assert.equal((await send(server.port, host, "/__nook/manifest", { headers: { authorization: `Bearer ${memberToken}` } })).status, 403);

    const scoped = await adminToken(dataDir, server.port, { app: tasks.appId });
    const asScoped = await run(["db", "list", notes.appId, "--api", API], scoped);
    assert.equal(asScoped.code, 1);
    assert.equal((await send(server.port, host, "/__nook/logs", { headers: { authorization: `Bearer ${scoped}` } })).status, 403);
    const ownApp = await run(["inspect", tasks.appId, "--api", API, "--json"], scoped);
    assert.equal(ownApp.code, 0, ownApp.stderr);
    const list = await run(["apps", "list", "--api", API, "--json"], scoped);
    assert.deepEqual((json(list.stdout).apps as { appId: string }[]).map((entry) => entry.appId), [tasks.appId]);
    const control = (path: string, method: string, withToken: string) => send(server.port, "nook.example.test", path, { method, body: method === "POST" ? "{}" : undefined, headers: { authorization: `Bearer ${withToken}`, "content-type": "application/json" } });
    for (const [path, method] of [["/v1/apps", "POST"], [`/v1/me/apps/${notes.appId}/archive`, "POST"], [`/v1/me/apps/${notes.appId}/storage/private/${"0".repeat(32)}`, "DELETE"], [`/v1/apps/${notes.appId}/domains`, "GET"]]) {
        assert.equal((await control(path, method, scoped)).status, 403, `${method} ${path} with another app's token`);
        assert.equal((await control(path, method, memberToken)).status, 403, `${method} ${path} with a member's token`);
        assert.equal((await send(server.port, "nook.example.test", path, { method })).status, 401, `${method} ${path} without a credential`);
    }
    const ownerList = await run(["apps", "list", "--api", API, "--json"], token);
    assert.deepEqual((json(ownerList.stdout).apps as { appId: string }[]).map((entry) => entry.appId).sort(), [notes.appId, tasks.appId].sort());
});

test("an action that runs for seconds does not delay a query, and an un-awaited late database call is logged while the server keeps serving", { timeout: 60_000 }, async () => {
    const actor = await notesBrowser.connect();
    const reader = await notesBrowser.connect();
    actor.send({ id: 1, op: "action.run", name: "slow", args: [2500] });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const started = Date.now();
    assert.deepEqual(await subscribe(reader, 1, "list"), ["first note", "from the browser"]);
    const queryMs = Date.now() - started;
    const action = await actor.take(op("action.result", 1));
    assert.ok(Date.now() - started > 1500, "the action was still running when the query answered");
    assert.ok(queryMs < 1000, `the query took ${queryMs} ms`);
    assert.equal(action.result, true);

    const late = await mutate(reader, 2, "addLate", "too late");
    assert.equal(late.result, "returned");
    const logged = await waitFor(() => server.logs().find((line) => line.msg === "unhandled rejection in app code"));
    assert.match(JSON.stringify(logged.error), /A database call ran after its transaction ended/);
    assert.equal((await send(server.port, "nook.example.test", "/healthz")).status, 200);
    assert.deepEqual(await subscribe(reader, 3, "list"), ["first note", "from the browser"]);
    await Promise.all([actor.close(), reader.close()]);
});

test("with NOOK_LIMIT_ACTION_WORKERS=1, a second action anywhere on the server is refused while one runs", { timeout: 60_000 }, async () => {
    const busy = await notesBrowser.connect();
    const other = await notesBrowser.connect();
    busy.send({ id: 1, op: "action.run", name: "slow", args: [1500] });
    await new Promise((resolve) => setTimeout(resolve, 300));
    other.send({ id: 1, op: "action.run", name: "slow", args: [10] });
    assert.equal((await other.take(op("error", 1))).error, "The server is running as many actions as it allows. Try again shortly.");
    assert.equal((await busy.take(op("action.result", 1))).result, true);
    other.send({ id: 2, op: "action.run", name: "slow", args: [10] });
    assert.equal((await other.take(op("action.result", 2))).result, true);
    await Promise.all([busy.close(), other.close()]);
});

test("archive stops an app and restore brings it back with its data; terminate ends it for good", { timeout: 120_000 }, async () => {
    const host = new URL(notes.url).host;
    const open = await notesBrowser.connect();
    const archived = await nook(["apps", "archive", notes.appId, "--api", API], { port: server.port, token });
    assert.equal(archived.code, 0, archived.stderr);
    assert.match(archived.stdout, /^Its data, files, log, server environment, hostnames and stored versions are kept\.$/m);
    await open.closed;
    const closed = await send(server.port, host, "/");
    assert.equal(closed.status, 503);
    assert.match(json(closed.text).error as string, /archived/);
    await assert.rejects(notesBrowser.socket(), /503/);
    const update = await nook(["deploy", notesDir, "--api", API], { port: server.port, token, cwd: notesDir });
    assert.equal(update.code, 1);
    assert.match(update.stderr, /archived/);

    const restored = await nook(["apps", "restore", notes.appId, "--api", API], { port: server.port, token });
    assert.equal(restored.code, 0, restored.stderr);
    const socket = await notesBrowser.connect();
    assert.deepEqual(await subscribe(socket, 1, "list"), ["first note", "from the browser"]);
    await socket.close();

    const doomed = await deploy(makeApp(tasksServer().replace('"Tasks"', '"Doomed"')), { port: server.port, token });
    const terminated = await nook(["apps", "terminate", doomed.appId, "--yes", "--api", API], { port: server.port, token });
    assert.equal(terminated.code, 0, terminated.stderr);
    assert.match(terminated.stdout, new RegExp(`kept until the server's operator deletes them with nook admin purge ${doomed.appId}\\.\n$`));
    assert.equal((await send(server.port, new URL(doomed.url).host, "/")).status, 410);
    const revived = await nook(["apps", "restore", doomed.appId, "--api", API], { port: server.port, token });
    assert.equal(revived.code, 1);
});

test("hostnames are added, listed and removed within the app URL template", { timeout: 60_000 }, async () => {
    const run = (args: string[]) => nook(args, { port: server.port, token, cwd: notesDir });
    const added = await run(["domains", "add", "jot-nook.example.test", "--api", API]);
    assert.equal(added.code, 0, added.stderr);
    assert.equal(added.stdout, `Registered domain.\nDomain: https://jot-nook.example.test\nApp id: ${notes.appId}\n`);
    const outside = await run(["domains", "add", "jot.elsewhere.test", "--api", API]);
    assert.equal(outside.code, 1);
    const taken = await run(["domains", "add", "tasks-nook.example.test", "--api", API]);
    assert.equal(taken.code, 1);
    const listed = await run(["domains", "list", "--api", API]);
    assert.equal(listed.stdout, "notes-nook.example.test\njot-nook.example.test\n");

    const alias = new Browser(server.port, "https://jot-nook.example.test");
    const socket = await alias.connect();
    assert.deepEqual(await subscribe(socket, 1, "list"), ["first note", "from the browser"]);
    await socket.close();
    const manifest = json((await nook(["inspect", notes.appId, "--api", API, "--json"], { port: server.port, token })).stdout);
    assert.deepEqual((manifest.domains as { hostname: string }[]).map((domain) => domain.hostname), ["notes-nook.example.test", "jot-nook.example.test"]);

    const removed = await run(["domains", "remove", "jot-nook.example.test", "--api", API]);
    assert.equal(removed.code, 0, removed.stderr);
    assert.equal((await send(server.port, "jot-nook.example.test", "/")).status, 404);
    const primary = await run(["domains", "remove", "notes-nook.example.test", "--api", API]);
    assert.equal(primary.code, 1);
});

test("after a stop, and after a SIGKILL, rows, files and guest sessions are still there", { timeout: 120_000 }, async () => {
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        const exit = await server.kill(signal);
        assert.equal(signal === "SIGTERM" ? exit.code : exit.signal, signal === "SIGTERM" ? 0 : "SIGKILL");
        server = await startServer(dataDir, settings);
        const browser = new Browser(server.port, notes.url);
        browser.cookie = notesBrowser.cookie;
        const session = await browser.fetch("/__nook/auth/session", { method: "POST" });
        assert.equal(session.status, 200);
        assert.deepEqual(session.headers["set-cookie"], undefined, "the old guest session is still valid");
        const socket = await browser.connect();
        assert.deepEqual(await subscribe(socket, 1, "list"), ["first note", "from the browser"]);
        await socket.close();
        const download = await browser.fetch(`/storage/${uploadedKey}`);
        assert.equal(download.status, 200);
        assert.equal(download.text, "file bytes");
    }
});

test("the owner deletes a stored file through the API", { timeout: 60_000 }, async () => {
    const deleted = await nook(["storage", "delete", uploadedKey, notes.appId, "--api", API], { port: server.port, token, cwd: notesDir });
    assert.equal(deleted.code, 0, deleted.stderr);
    assert.equal(deleted.stdout, `Deleted ${uploadedKey}.\n`);
    const browser = new Browser(server.port, notes.url);
    browser.cookie = notesBrowser.cookie;
    assert.equal((await browser.fetch(`/storage/${uploadedKey}`)).status, 404);
    const again = await nook(["storage", "delete", uploadedKey, notes.appId, "--api", API], { port: server.port, token, cwd: notesDir });
    assert.equal(again.code, 1);
});
