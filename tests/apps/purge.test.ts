// `nook admin purge` against a running server: it refuses an app that is not terminated, or terminated a moment
// ago, then deletes everything a terminated app left behind while the server keeps serving the others.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { dataPaths } from "../../dist/platform/data-dir.js";
import { openPlatformDatabase } from "../../dist/platform/sqlite-stores.js";
import { signInBrowser, signInToApp } from "../platform/accounts-helpers.ts";
import { OWNER_PASSWORD } from "../platform/helpers.ts";
import { API, Browser, adminToken, deploy, makeApp, makeTempDir, mutate, nook, notesServer, send, startServer, subscribe, tasksServer, type Running } from "./helpers.ts";

const started: Running[] = [];
after(async () => {
    await Promise.all(started.map((server) => server.kill("SIGKILL")));
});

function purge(dataDir: string, ref: string) {
    return nook(["admin", "purge", ref, "--json", "--data-dir", dataDir], { port: 0 });
}

function openFiles(pid: number): string[] {
    return readdirSync(`/proc/${pid}/fd`).flatMap((fd) => {
        try {
            return [readlinkSync(`/proc/${pid}/fd/${fd}`)];
        }
        catch {
            return [];
        }
    });
}

test("purge refuses a live or freshly terminated app, then removes every trace of a terminated one while the others keep serving", { timeout: 180_000 }, async () => {
    const dataDir = join(makeTempDir("purge-"), "data");
    const paths = dataPaths(dataDir);
    const server = await startServer(dataDir);
    started.push(server);
    const token = await adminToken(dataDir, server.port);
    const notes = await deploy(makeApp(notesServer(), { ".env.nook.server": "SECRET=shh\n" }), { port: server.port, token });
    const tasks = await deploy(makeApp(tasksServer()), { port: server.port, token });

    const socket = await new Browser(server.port, notes.url).connect();
    assert.equal((await mutate(socket, 1, "add", "to be purged")).op, "mutation.result");
    await socket.close();
    const signedIn = await signInToApp(server.port, await signInBrowser(server.port, "robin", OWNER_PASSWORD), notes.url);
    const upload = await new Browser(server.port, notes.url).fetch("/storage", { method: "POST", headers: { "content-type": "text/plain", authorization: `Bearer ${signedIn.id_token}` }, body: "purge me" });
    assert.equal(upload.status, 201, upload.text);
    const taskSocket = await new Browser(server.port, tasks.url).connect();
    await mutate(taskSocket, 1, "add", "kept");
    await taskSocket.close();

    const live = await purge(dataDir, notes.slug);
    assert.notEqual(live.code, 0);
    assert.match(live.stderr, /is active, not terminated/);

    const terminated = await nook(["apps", "terminate", notes.appId, "--yes", "--api", API], { port: server.port, token });
    assert.equal(terminated.code, 0, terminated.stderr);
    const tooSoon = await purge(dataDir, notes.appId);
    assert.notEqual(tooSoon.code, 0);
    assert.match(tooSoon.stderr, /terminated less than 60 s ago/);

    const database = openPlatformDatabase(paths);
    const store = new DatabaseSync(paths.platformDatabase);
    store.prepare("UPDATE apps SET updated_at = updated_at - 120000 WHERE id = ?").run(notes.appId);
    store.close();
    const databaseDir = readdirSync(paths.appDatabases).map((name) => join(paths.appDatabases, name));
    assert.equal(databaseDir.length, 2);
    const purged = await purge(dataDir, notes.appId);
    assert.equal(purged.code, 0, purged.stderr);
    assert.deepEqual((JSON.parse(purged.stdout) as { removed: string[] }).removed, ["stored files", "database", "deployed versions", "log", "server environment"]);

    assert.equal(readdirSync(paths.appDatabases).length, 1, "only the other app's database is left");
    assert.ok(!existsSync(join(paths.artifacts, notes.appId)));
    assert.ok(!existsSync(join(paths.logs, notes.appId)));
    assert.deepEqual(database.platform.getAppServerEnv(notes.appId), {});
    assert.equal(database.platform.getApp(notes.appId)?.status, "terminated", "the record stays, so the id and slug are never reused");
    const remaining = readdirSync(join(paths.files, "objects"), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    assert.deepEqual(remaining, [], "the stored file is gone");
    database.close();
    assert.deepEqual(openFiles(server.pid).filter((path) => path.includes(" (deleted)")), [], "the server holds no deleted file open, so the space is free now");

    assert.equal((await send(server.port, new URL(notes.url).host, "/")).status, 410);
    const reader = await new Browser(server.port, tasks.url).connect();
    assert.deepEqual(await subscribe(reader, 1, "list"), ["kept"]);
    await reader.close();

    const again = await purge(dataDir, notes.slug);
    assert.equal(again.code, 0, again.stderr);
    assert.deepEqual((JSON.parse(again.stdout) as { removed: string[] }).removed, []);
    await server.kill();
});
