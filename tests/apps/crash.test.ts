// A deploy stopped by SIGKILL between any two steps of the activation order: after a restart the
// app serves one consistent version, keeps its data, and the same deploy succeeds when sent again.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { dataPaths } from "../../dist/platform/data-dir.js";
import { openPlatformDatabase } from "../../dist/platform/sqlite-stores.js";
import { Browser, adminToken, makeApp, makeTempDir, mutate, nook, notesServer, send, startServer, subscribe, tasksServer, type Running } from "./helpers.ts";

const API_HOST = "nook.example.test";

async function payload(appDir: string): Promise<{ body: string; version: string }> {
    const out = join(appDir, "artifact.json");
    const run = await nook(["build", appDir, "--out", out], { port: 0 });
    assert.equal(run.code, 0, run.stderr);
    const envelope = JSON.parse(readFileSync(out, "utf8")) as { artifact: unknown; artifactHash: string; clientBundle: string };
    return { body: JSON.stringify({ artifact: envelope.artifact, clientBundle: envelope.clientBundle, clientVersion: "test" }), version: envelope.artifactHash };
}

function putDeploy(server: Running, token: string, path: string, body: string, method = "PUT") {
    return send(server.port, API_HOST, path, { method, body, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });
}

function appRecord(dataDir: string, appId: string) {
    const database = openPlatformDatabase(dataPaths(dataDir));
    try {
        return database.platform.getApp(appId)!;
    }
    finally {
        database.close();
    }
}

/** The served version agrees with itself: the record, the manifest, the client bundle and the schema. */
async function assertConsistent(server: Running, dataDir: string, token: string, appId: string, url: string, expected: string, rows: string[]): Promise<void> {
    const record = appRecord(dataDir, appId);
    assert.equal(record.intendedVersion, null);
    assert.equal(record.activeVersion, expected);
    const host = new URL(url).host;
    const manifest = JSON.parse((await send(server.port, host, "/__nook/manifest", { headers: { authorization: `Bearer ${token}` } })).text) as { artifactHash: string; clientBundleHash: string; queries: string[] };
    assert.equal(manifest.artifactHash, expected);
    const client = await send(server.port, host, "/client.js");
    assert.equal(`sha256:${createHash("sha256").update(client.body).digest("hex")}`, manifest.clientBundleHash);
    const browser = new Browser(server.port, url);
    const socket = await browser.connect();
    assert.deepEqual(await subscribe(socket, 1, "list"), rows);
    await socket.close();
}

const started: Running[] = [];
async function start(dataDir: string, options?: Parameters<typeof startServer>[1]): Promise<Running> {
    const server = await startServer(dataDir, options);
    started.push(server);
    return server;
}

after(async () => {
    await Promise.all(started.map((server) => server.kill("SIGKILL")));
});

test("a deploy killed after each step of the activation order leaves one consistent version after restart", { timeout: 300_000 }, async () => {
    const dataDir = join(makeTempDir("crash-"), "data");
    const first = makeApp(notesServer());
    const second = makeApp(notesServer({ extra: "extra: table({ text: string() })" }));
    const [v1, v2] = await Promise.all([payload(first), payload(second)]);
    assert.notEqual(v1.version, v2.version);

    let server = await start(dataDir);
    const token = await adminToken(dataDir, server.port);
    const created = await putDeploy(server, token, "/v1/apps", v1.body, "POST");
    assert.equal(created.status, 201, created.text);
    const { appId, url } = JSON.parse(created.text) as { appId: string; url: string };
    const writer = await new Browser(server.port, url).connect();
    await mutate(writer, 1, "add", "kept");
    await writer.close();
    await server.kill();

    let current = v1;
    // Whether the new version is served after the restart, and whether start-up had to finish its deploy.
    for (const [step, survives, finished] of [["stored", false, false], ["intended", true, true], ["activated", true, true], ["marked", true, false]] as const) {
        const target = current === v1 ? v2 : v1;
        const crashing = await start(dataDir, { script: "tests/apps/crash-server.ts", env: { APPS_TEST_KILL_AFTER: step } });
        await assert.rejects(putDeploy(crashing, token, `/v1/apps/${appId}`, target.body));
        assert.equal((await crashing.exited).signal, "SIGKILL", step);

        server = await start(dataDir);
        const served = survives ? target : current;
        await assertConsistent(server, dataDir, token, appId, url, served.version, ["kept"]);
        assert.equal(server.logs().some((line) => line.msg === "finished a deploy that a stop interrupted"), finished, step);
        const retried = await putDeploy(server, token, `/v1/apps/${appId}`, target.body);
        assert.equal(retried.status, 200, `${step}: ${retried.text}`);
        await assertConsistent(server, dataDir, token, appId, url, target.version, ["kept"]);
        current = target;
        await server.kill();
    }

    await server.kill();
});

test("a first deploy stopped at any step leaves no app behind, so sending it again gets the same slug", { timeout: 300_000 }, async () => {
    const dataDir = join(makeTempDir("crash-first-"), "data");
    let server = await start(dataDir);
    const token = await adminToken(dataDir, server.port);
    await server.kill();
    for (const step of ["stored", "intended", "activated"] as const) {
        const first = await payload(makeApp(notesServer({ name: `First ${step}` })));
        const crashing = await start(dataDir, { script: "tests/apps/crash-server.ts", env: { APPS_TEST_KILL_AFTER: step } });
        await assert.rejects(putDeploy(crashing, token, "/v1/apps", first.body, "POST"));
        assert.equal((await crashing.exited).signal, "SIGKILL", step);

        server = await start(dataDir);
        assert.ok(server.logs().some((line) => line.msg === "removed an app whose first deploy a stop interrupted"), step);
        const created = await putDeploy(server, token, "/v1/apps", first.body, "POST");
        assert.equal(created.status, 201, `${step}: ${created.text}`);
        const { appId, url } = JSON.parse(created.text) as { appId: string; url: string };
        assert.equal(url, `https://first-${step}-nook.example.test`, `${step}: the retry keeps the slug`);
        await assertConsistent(server, dataDir, token, appId, url, first.version, []);
        await server.kill();
    }
});

test("an update with a new server environment runs with it only once its version is active, also across a stop", { timeout: 300_000 }, async () => {
    const dataDir = join(makeTempDir("crash-env-"), "data");
    const withEnv = (body: string, secret: string, extra: Record<string, unknown> = {}) => JSON.stringify({ ...JSON.parse(body) as object, serverEnv: { mode: "replace", values: { SECRET: secret } }, ...extra });
    const [v1, v2] = await Promise.all([payload(makeApp(notesServer())), payload(makeApp(notesServer({ extra: "extra: table({ text: string() })" })))]);
    const v3 = await payload(makeApp(tasksServer().replace('name: "Tasks"', 'name: "Notes"')));
    let server = await start(dataDir);
    const token = await adminToken(dataDir, server.port);
    const created = await putDeploy(server, token, "/v1/apps", withEnv(v1.body, "one"), "POST");
    assert.equal(created.status, 201, created.text);
    const { appId, url } = JSON.parse(created.text) as { appId: string; url: string };
    const secretOf = async (running: Running) => {
        const socket = await new Browser(running.port, url).connect();
        const value = await subscribe(socket, 1, "secret");
        await socket.close();
        return value;
    };
    const writer = await new Browser(server.port, url).connect();
    await mutate(writer, 1, "add", "kept");
    await writer.close();
    await server.kill();

    // Stopped after the new version and its environment were recorded: start-up finishes both together.
    let crashing = await start(dataDir, { script: "tests/apps/crash-server.ts", env: { APPS_TEST_KILL_AFTER: "intended" } });
    await assert.rejects(putDeploy(crashing, token, `/v1/apps/${appId}`, withEnv(v2.body, "two")));
    server = await start(dataDir);
    await assertConsistent(server, dataDir, token, appId, url, v2.version, ["kept"]);
    assert.equal(await secretOf(server), "two");
    await server.kill();

    // Stopped before the new environment was recorded: the old version keeps the old environment.
    crashing = await start(dataDir, { script: "tests/apps/crash-server.ts", env: { APPS_TEST_KILL_AFTER: "stored" } });
    await assert.rejects(putDeploy(crashing, token, `/v1/apps/${appId}`, withEnv(v1.body, "lost")));
    server = await start(dataDir);
    await assertConsistent(server, dataDir, token, appId, url, v2.version, ["kept"]);
    assert.equal(await secretOf(server), "two");
    await server.kill();

    // A destructive update stopped after it was recorded cannot be finished without its confirmation, so start-up drops it,
    // and the old version runs with the old environment, not the one the dropped deploy brought.
    crashing = await start(dataDir, { script: "tests/apps/crash-server.ts", env: { APPS_TEST_KILL_AFTER: "intended" } });
    await assert.rejects(putDeploy(crashing, token, `/v1/apps/${appId}`, withEnv(v3.body, "three", { deleteTables: [{ table: "notes", rowCount: 1 }] })));
    server = await start(dataDir);
    assert.ok(server.logs().some((line) => line.msg === "dropped a deploy that a stop interrupted"));
    await assertConsistent(server, dataDir, token, appId, url, v2.version, ["kept"]);
    assert.equal(await secretOf(server), "two");
    await server.kill();
});
