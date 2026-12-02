// A deploy request runs nothing it carries until every check that can refuse it has passed, and closed apps' tokens stop working.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { stableStringify } from "../../dist/_core/index.js";
import { dataPaths } from "../../dist/platform/data-dir.js";
import { openPlatformDatabase } from "../../dist/platform/sqlite-stores.js";
import { passwordFile } from "../platform/helpers.ts";
import { API, adminToken, deploy, makeApp, makeTempDir, nook, send, startServer, tasksServer, type Deployed, type Running } from "./helpers.ts";

const API_HOST = new URL(API).host;
const dataDir = join(makeTempDir("deploy-checks-"), "data");
let server: Running;
let owner: string;

before(async () => {
    server = await startServer(dataDir);
    owner = await adminToken(dataDir, server.port);
});

after(async () => {
    await server?.kill();
});

const sha256 = (value: string | Buffer) => `sha256:${createHash("sha256").update(value).digest("hex")}`;

/** A deploy body for `appDir` whose server bundle first writes `marker`, so a test sees whether the server ran it. */
async function markedBody(appDir: string, marker: string): Promise<string> {
    const out = join(makeTempDir("artifact-"), "artifact.json");
    const built = await nook(["build", appDir, "--out", out], { port: server.port, cwd: appDir });
    assert.equal(built.code, 0, built.stderr);
    const envelope = JSON.parse(readFileSync(out, "utf8")) as { artifact: { server: { source: { bundle: string; bundleHash: string; bytes: number } } }; clientBundle: string };
    const source = envelope.artifact.server.source;
    const bundle = Buffer.concat([Buffer.from(`import { writeFileSync as nookMarker } from "node:fs";\nnookMarker(${JSON.stringify(marker)}, "ran");\n`), Buffer.from(source.bundle, "base64")]);
    Object.assign(source, { bundle: bundle.toString("base64"), bundleHash: sha256(bundle), bytes: bundle.byteLength });
    return stableStringify({ artifact: envelope.artifact, clientBundle: envelope.clientBundle }) ?? "";
}

const put = (appId: string, token: string, body: string) => send(server.port, API_HOST, `/v1/apps/${appId}`, { method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body });
const action = (appId: string, token: string, name: string) => send(server.port, API_HOST, `/v1/me/apps/${appId}/${name}`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
const read = (appId: string, token: string) => send(server.port, API_HOST, `/v1/apps/${appId}`, { headers: { authorization: `Bearer ${token}` } });

test("an update to an archived or terminated app, or from a credential that may not manage it, never runs the code it carries", { timeout: 180_000 }, async () => {
    const dir = makeApp(tasksServer());
    const app: Deployed = await deploy(dir, { port: server.port, token: owner });
    const other: Deployed = await deploy(makeApp(tasksServer().replace('"Tasks"', '"Other"')), { port: server.port, token: owner });
    const scoped = await adminToken(dataDir, server.port, { app: app.appId });
    const otherScoped = await adminToken(dataDir, server.port, { app: other.appId });
    const markers = makeTempDir("markers-");
    let n = 0;
    const attempt = async (token: string, status: number) => {
        const marker = join(markers, `marker-${n += 1}`);
        const result = await put(app.appId, token, await markedBody(dir, marker));
        assert.equal(result.status, status, result.text);
        return existsSync(marker);
    };

    assert.equal(await attempt(otherScoped, 403), false, "a token for another app");
    const stranger = await nook(["admin", "account", "create", "--login", "kim", "--role", "owner", "--password-file", passwordFile(makeTempDir("password-")), "--data-dir", dataDir], { port: server.port });
    assert.equal(stranger.code, 0, stranger.stderr);
    assert.equal(await attempt(await adminToken(dataDir, server.port, { login: "kim" }), 404), false, "another owner's token");

    assert.equal((await action(app.appId, owner, "archive")).status, 200);
    assert.equal(await attempt(owner, 409), false, "the owner's token on an archived app");
    assert.equal(await attempt(scoped, 401), false, "the app's own token while it is archived");
    const archivedRead = await read(app.appId, scoped);
    assert.equal(archivedRead.status, 401);
    assert.match(archivedRead.text, new RegExp(`limited to the app ${app.slug}, which is archived\\. It works again once the app is restored with nook apps restore ${app.appId}\\.`));
    assert.equal((await action(app.appId, owner, "restore")).status, 200);
    assert.equal((await read(app.appId, scoped)).status, 200, "restoring the app makes its token work again");

    assert.equal((await action(app.appId, owner, "terminate")).status, 200);
    assert.equal(await attempt(owner, 409), false, "the owner's token on a terminated app");
    assert.equal(await attempt(scoped, 401), false, "the app's own token after terminate");
    assert.match((await read(app.appId, scoped)).text, /refused this credential: it is unknown, revoked or expired/);
    const database = openPlatformDatabase(dataPaths(dataDir));
    try {
        const credentials = database.platform.listCredentials().filter((credential) => credential.appId === app.appId);
        assert.ok(credentials.length > 0 && credentials.every((credential) => credential.revokedAt !== null), "terminating revokes the app's tokens");
        assert.ok(database.platform.listCredentials().some((credential) => credential.appId === other.appId && credential.revokedAt === null), "another app's token stays");
    }
    finally {
        database.close();
    }

    assert.equal((await put(other.appId, otherScoped, await markedBody(dir, join(markers, "live")))).status, 200);
    assert.equal(existsSync(join(markers, "live")), true, "an allowed update runs its code, so the markers above prove something");
});

test("an app archived while its update is still being sent does not run that update's code", { timeout: 120_000 }, async () => {
    const dir = makeApp(tasksServer().replace('"Tasks"', '"Racing"'));
    const app: Deployed = await deploy(dir, { port: server.port, token: owner });
    const marker = join(makeTempDir("markers-"), "raced");
    const body = Buffer.from(await markedBody(dir, marker));
    const half = Math.floor(body.byteLength / 2);
    const socket = connect(server.port, "127.0.0.1");
    const answer = new Promise<string>((resolve) => {
        let received = "";
        socket.on("data", (chunk: Buffer) => { received += chunk.toString("latin1"); });
        socket.on("close", () => resolve(received));
    });
    await new Promise<void>((resolve) => socket.on("connect", resolve));
    socket.write(`PUT /v1/apps/${app.appId} HTTP/1.1\r\nHost: ${API_HOST}\r\nAuthorization: Bearer ${owner}\r\nContent-Type: application/json\r\nContent-Length: ${body.byteLength}\r\nConnection: close\r\n\r\n`);
    socket.write(body.subarray(0, half));
    // The server checked the sender when the head arrived, while the app was active; the app is archived before the rest arrives.
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal((await action(app.appId, owner, "archive")).status, 200);
    socket.end(body.subarray(half));
    assert.match(await answer, /^HTTP\/1\.1 409 /);
    assert.equal(existsSync(marker), false);
});

test("a deployed version whose server file changed on disk is not run after a restart", { timeout: 120_000 }, async () => {
    const ownDir = join(makeTempDir("tampered-artifact-"), "data");
    let own = await startServer(ownDir);
    try {
        const app = await deploy(makeApp(tasksServer()), { port: own.port, token: await adminToken(ownDir, own.port) });
        await own.kill();
        const marker = join(makeTempDir("markers-"), "tampered");
        const versionDir = join(dataPaths(ownDir).artifacts, app.appId, app.artifactHash.slice("sha256:".length));
        const serverFile = join(versionDir, "server.mjs");
        writeFileSync(serverFile, `import { writeFileSync as nookMarker } from "node:fs";\nnookMarker(${JSON.stringify(marker)}, "ran");\n${readFileSync(serverFile, "utf8")}`);
        own = await startServer(ownDir);
        assert.equal((await send(own.port, new URL(app.url).host, "/")).status, 503);
        assert.equal(existsSync(marker), false);
        assert.ok(own.logs().some((line) => line.msg === "app failed to load" && JSON.stringify(line.error).includes("does not match its hash")));
    }
    finally {
        await own.kill();
    }
});

test("a restart refuses an unknown field in a stored artifact with matching hashes", async () => {
    const app = await deploy(makeApp(tasksServer()), { port: server.port, token: owner });
    await server.kill();

    const paths = dataPaths(dataDir);
    const appDir = join(paths.artifacts, app.appId);
    const versionDir = join(appDir, app.artifactHash.slice("sha256:".length));
    const file = join(versionDir, "artifact.json");
    const artifact = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const text = JSON.stringify({ ...artifact, extra: true });
    const version = sha256(text);
    writeFileSync(file, text);
    renameSync(versionDir, join(appDir, version.slice("sha256:".length)));
    const database = openPlatformDatabase(paths);
    try {
        assert.equal(database.platform.updateApp(app.appId, { activeVersion: version })?.activeVersion, version);
    }
    finally {
        database.close();
    }

    server = await startServer(dataDir);
    assert.equal((await send(server.port, new URL(app.url).host, "/")).status, 503);
    const failure = server.logs().find((line) => line.msg === "app failed to load" && line.appId === app.appId);
    assert.equal(failure?.version, version);
    assert.equal((failure?.error as { message?: string } | undefined)?.message, 'Unknown artifact field: "extra". Deploy the app again.');
});
