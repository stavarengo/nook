// Nobody makes the server hold a large request body it would refuse: who may send it is settled, and a declared length over the
// limit is refused, before the body is read. Each request declares a large body and sends only its first kilobyte, so a server
// that reads before deciding never answers.
import assert from "node:assert/strict";
import { connect } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { signInBrowser, signInToApp } from "../platform/accounts-helpers.ts";
import { OWNER_PASSWORD } from "../platform/helpers.ts";
import { API, Browser, adminToken, deploy, makeApp, makeTempDir, startServer, type Deployed, type Running } from "./helpers.ts";

const API_HOST = new URL(API).host;
const MIB = 1024 * 1024;
const dataDir = join(makeTempDir("bodies-"), "data");
let server: Running;
let owner: string;
let app: Deployed;

const echoServer = `import { app, endpoint, string, table } from "nook/server";

export default app({
  name: "Echo",
  schema: { notes: table({ text: string() }) },
  endpoints: {
    echo: endpoint({ method: "POST", path: "/api/echo" }, async (ctx, req) => ({ bytes: (await req.bytes()).byteLength }))
  }
});
`;

before(async () => {
    server = await startServer(dataDir);
    owner = await adminToken(dataDir, server.port);
    app = await deploy(makeApp(echoServer), { port: server.port, token: owner });
});

after(async () => {
    await server?.kill();
});

type Answer = { status: number; head: string; closed: boolean };

/** Sends the head of a request that declares `declared` body bytes, then 1 KiB of it, and waits up to 5 s for the status line. */
function partial(host: string, method: string, path: string, declared: number, headers: Record<string, string> = {}): Promise<Answer | null> {
    return new Promise((resolve) => {
        const socket = connect(server.port, "127.0.0.1");
        let received = "";
        let settled = false;
        const finish = (answer: Answer | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            socket.destroy();
            resolve(answer);
        };
        const timer = setTimeout(() => finish(null), 5000);
        const lines = [`${method} ${path} HTTP/1.1`, `Host: ${host}`, `Content-Length: ${declared}`, "Content-Type: application/octet-stream", ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`)];
        socket.on("connect", () => socket.write(`${lines.join("\r\n")}\r\n\r\n${"x".repeat(1024)}`));
        socket.on("data", (chunk: Buffer) => {
            received += chunk.toString("latin1");
            const end = received.indexOf("\r\n\r\n");
            if (end >= 0) {
                const head = received.slice(0, end);
                finish({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1]), head, closed: /\r\nconnection: close/i.test(head) });
            }
        });
        socket.on("error", () => finish(null));
    });
}

function assertRefused(answer: Answer | null, status: number, what: string): void {
    assert.ok(answer, `${what}: the server waited for the body instead of answering`);
    assert.equal(answer.status, status, `${what}: ${answer.head}`);
    assert.ok(answer.closed, `${what}: the connection closes, so the rest of the body is not read either`);
}

test("an app refuses an upload from someone who may not upload, and one declared over the file limit, before reading it", { timeout: 60_000 }, async () => {
    const host = new URL(app.url).host;
    const browser = new Browser(server.port, app.url);
    await browser.open();
    const sameOrigin = { origin: app.url, "sec-fetch-site": "same-origin" };
    assertRefused(await partial(host, "POST", "/storage", 20 * MIB, sameOrigin), 403, "a visitor with no session");
    assertRefused(await partial(host, "POST", "/storage", 20 * MIB, { ...sameOrigin, cookie: browser.cookie }), 403, "a guest, while guest uploads are off");
    const signedIn = await signInToApp(server.port, await signInBrowser(server.port, "robin", OWNER_PASSWORD), app.url);
    const bearer = { ...sameOrigin, authorization: `Bearer ${signedIn.id_token}` };
    assertRefused(await partial(host, "POST", "/storage", 26 * MIB, bearer), 413, "a signed-in person, declaring more than the 25 MiB limit");
    const allowed = await partial(host, "POST", "/storage", 20 * MIB, bearer);
    assert.equal(allowed, null, "a signed-in person within the limit is read, which shows the refusals above came before reading");
    assertRefused(await partial(host, "POST", "/api/echo", 3 * MIB, { ...sameOrigin, cookie: browser.cookie }), 413, "an endpoint, declaring more than its 2 MiB limit");
});

test("the control API refuses a deploy before reading it unless an owner's credential may send it", { timeout: 60_000 }, async () => {
    const other = await deploy(makeApp(echoServer.replace('"Echo"', '"Other"')), { port: server.port, token: owner });
    const otherScoped = await adminToken(dataDir, server.port, { app: other.appId });
    const bearer = (token: string) => ({ authorization: `Bearer ${token}`, "content-type": "application/json" });
    const big = 30 * MIB;
    assertRefused(await partial(API_HOST, "POST", "/v1/apps", big), 401, "a new deploy with no credential");
    assertRefused(await partial(API_HOST, "PUT", `/v1/apps/${app.appId}`, big), 401, "an update with no credential");
    assertRefused(await partial(API_HOST, "POST", "/v1/apps", big, bearer(otherScoped)), 403, "a new deploy with a token limited to one app");
    assertRefused(await partial(API_HOST, "PUT", `/v1/apps/${app.appId}`, big, bearer(otherScoped)), 403, "an update with another app's token");
    assertRefused(await partial(API_HOST, "PUT", "/v1/apps/app_nosuchapp", big, bearer(owner)), 404, "an update of an app that does not exist");
    assertRefused(await partial(API_HOST, "PUT", `/v1/apps/${app.appId}`, 64 * MIB, bearer(owner)), 413, "a body declared past the deploy limit");
    assertRefused(await partial(API_HOST, "POST", "/v1/me/tokens", MIB, bearer(owner)), 413, "a route with the default limit");
    assert.equal(await partial(API_HOST, "PUT", `/v1/apps/${app.appId}`, big, bearer(owner)), null, "the owner's update is read");
});
