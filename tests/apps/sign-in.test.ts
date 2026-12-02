// Signed-in app requests verified in the same process through `services.signIn`, which a small
// stand-in module provides here until the sign-in service lands.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { WebSocket } from "ws";
import { appsModule, createAppsModule } from "../../dist/platform/apps/module.js";
import { parseConfig } from "../../dist/platform/config.js";
import { issueCredential } from "../../dist/platform/credentials.js";
import { createLogger } from "../../dist/platform/log.js";
import type { PlatformModule } from "../../dist/platform/module.js";
import { startPlatformServer, type RunningPlatform } from "../../dist/platform/serve.js";
import { makeApp, makeTempDir, nook, notesServer, op, send, type Frame } from "./helpers.ts";

const APP_ORIGIN = "https://notes-nook.example.test";
const APP_HOST = "notes-nook.example.test";
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const publicJwk = { ...publicKey.export({ format: "jwk" }), kid: "test-key", alg: "ES256", use: "sig" };
const session: { state: "active" | "revoked" | "down" } = { state: "active" };

const signInStandIn: PlatformModule = {
    name: "sign-in-stand-in",
    setup: () => ({
        signIn: {
            jwks() {
                if (session.state === "down") {
                    throw new Error("The sign-in database is locked.");
                }
                return { keys: [publicJwk] };
            },
            checkSession({ claims }) {
                if (session.state === "down") {
                    throw new Error("The sign-in database is locked.");
                }
                return session.state === "revoked"
                    ? { reason: "revoked", status: "login_required" }
                    : { aliases: [`${String(claims.nook_provider)}:${String(claims.pairwise_sub)}`], status: "active", subject: `${String(claims.nook_provider)}:${String(claims.nook_sub)}` };
            }
        }
    })
};

function identityToken(overrides: Record<string, unknown> = {}): string {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const header = encode({ alg: "ES256", kid: "test-key", typ: "JWT" });
    const claims = encode({
        aud: `origin:${APP_ORIGIN}`,
        email: "ada@example.test",
        email_verified: true,
        exp: Math.floor(Date.now() / 1000) + 3600,
        identity_version: 2,
        iss: "https://nook.example.test",
        name: "Ada",
        nook_provider: "local",
        nook_sub: "usr_signedintestsubject01",
        pairwise_sub: "ps_pairwisetest0001",
        sid: "ses_test0001",
        ...overrides
    });
    const signature = sign("sha256", Buffer.from(`${header}.${claims}`), { key: privateKey, dsaEncoding: "ieee-p1363" });
    return `${header}.${claims}.${signature.toString("base64url")}`;
}

let deployBody: string;

async function startWith(modules: PlatformModule[], settings: Record<string, string> = {}): Promise<{ running: RunningPlatform; token: string }> {
    const dir = makeTempDir("sign-in-");
    const running = await startPlatformServer({
        config: parseConfig({ NOOK_PUBLIC_URL: "https://nook.example.test", NOOK_APP_URL_TEMPLATE: "https://{app}-nook.example.test", NOOK_DATA_DIR: join(dir, "data"), NOOK_PORT: "0", ...settings }),
        env: { NOOK_OWNER_LOGIN: "robin", NOOK_OWNER_PASSWORD: "correct horse battery staple" },
        log: createLogger(() => undefined),
        modules
    });
    const owner = running.services.identity.findAccountByLogin("robin")!;
    const token = issueCredential(running.services.platform, { ownerId: owner.id, kind: "personal", name: "test" }).token;
    const created = await send(running.port, "nook.example.test", "/v1/apps", { method: "POST", body: deployBody, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });
    assert.equal(created.status, 201, created.text);
    return { running, token };
}

function fromApp(extra: Record<string, string> = {}): Record<string, string> {
    return { origin: APP_ORIGIN, "sec-fetch-site": "same-origin", ...extra };
}

let server: RunningPlatform;

before(async () => {
    const appDir = makeApp(notesServer());
    const out = join(appDir, "artifact.json");
    const built = await nook(["build", appDir, "--out", out], { port: 0 });
    assert.equal(built.code, 0, built.stderr);
    const envelope = JSON.parse(readFileSync(out, "utf8")) as { artifact: unknown; clientBundle: string };
    deployBody = JSON.stringify({ artifact: envelope.artifact, clientBundle: envelope.clientBundle, clientVersion: "test" });
    server = (await startWith([signInStandIn, appsModule])).running;
});

after(async () => {
    await server?.stop();
});

function signedInSocket(port: number, token: string): Promise<{ ws: WebSocket; frames: Frame[]; take(match: (frame: Frame) => boolean): Promise<Frame> }> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/__nook/ws`, "nook.auth.v1", { headers: { host: APP_HOST, origin: APP_ORIGIN } });
    const frames: Frame[] = [];
    const taken = new Set<Frame>();
    const take = (match: (frame: Frame) => boolean) => new Promise<Frame>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`No matching frame. Received: ${JSON.stringify(frames)}`)), 10_000);
        const check = () => {
            const frame = frames.find((candidate) => !taken.has(candidate) && match(candidate));
            if (frame) {
                taken.add(frame);
                clearTimeout(timer);
                ws.off("message", check);
                resolve(frame);
            }
        };
        ws.on("message", check);
        check();
    });
    ws.on("message", (raw) => frames.push(JSON.parse(String(raw)) as Frame));
    return new Promise((resolve, reject) => {
        ws.once("open", () => {
            ws.send(JSON.stringify({ op: "auth.connect", token }));
            resolve({ ws, frames, take });
        });
        ws.once("error", reject);
    });
}

test("a signed-in request and socket are verified in-process with the local provider", async () => {
    const token = identityToken();
    const answer = await send(server.port, APP_HOST, "/__nook/auth/session", { method: "POST", headers: fromApp({ authorization: `Bearer ${token}` }) });
    assert.equal(answer.status, 200, answer.text);
    const auth = (JSON.parse(answer.text) as { auth: { isSignedIn: boolean; userId: string; provider: string } }).auth;
    assert.deepEqual([auth.isSignedIn, auth.userId, auth.provider], [true, "local:usr_signedintestsubject01", "local"]);

    const socket = await signedInSocket(server.port, token);
    const first = await socket.take(op("auth.result"));
    assert.equal((first.auth as { userId: string }).userId, "local:usr_signedintestsubject01");
    socket.ws.send(JSON.stringify({ id: 1, op: "mutation.run", name: "add", args: ["signed in"] }));
    assert.equal((await socket.take(op("mutation.result", 1))).result, "signed in");

    session.state = "down";
    try {
        const down = await send(server.port, APP_HOST, "/__nook/auth/session", { method: "POST", headers: fromApp({ authorization: `Bearer ${token}` }) });
        assert.equal(down.status, 503);
        assert.deepEqual(JSON.parse(down.text), { error: "Sign-in verification is temporarily unavailable. Try again." });
        socket.ws.send(JSON.stringify({ id: 2, op: "query.subscribe", name: "list", args: [] }));
        assert.equal((await socket.take(op("error", 2))).error, "Sign-in verification is temporarily unavailable. Try again.");
    }
    finally {
        session.state = "active";
    }
    socket.ws.send(JSON.stringify({ id: 3, op: "auth.get" }));
    assert.equal(((await socket.take(op("auth.result", 3))).auth as { isSignedIn: boolean }).isSignedIn, true);
    socket.ws.close();
});

test("an action's result is not sent to a session that was revoked while it ran", async () => {
    const socket = await signedInSocket(server.port, identityToken());
    await socket.take(op("auth.result"));
    socket.ws.send(JSON.stringify({ id: 1, op: "action.run", name: "slow", args: [1500] }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    session.state = "revoked";
    try {
        const answer = await socket.take((frame) => frame.id === 1);
        assert.deepEqual([answer.op, answer.result], ["error", undefined]);
        assert.equal(answer.error, "The sign-in session ended while the action ran.");
    }
    finally {
        session.state = "active";
    }
    socket.ws.close();
});

test("revoked sessions, other providers, and tokens in a URL other than a private download are refused", async () => {
    session.state = "revoked";
    try {
        const revoked = await send(server.port, APP_HOST, "/__nook/auth/session", { method: "POST", headers: fromApp({ authorization: `Bearer ${identityToken()}` }) });
        assert.equal(revoked.status, 401);
    }
    finally {
        session.state = "active";
    }
    const google = await send(server.port, APP_HOST, "/__nook/auth/session", { method: "POST", headers: fromApp({ authorization: `Bearer ${identityToken({ nook_provider: "google" })}` }) });
    assert.equal(google.status, 401);

    const token = identityToken();
    const inUrl = await send(server.port, APP_HOST, `/__nook/auth/session?nook_token=${token}`, { method: "POST", headers: fromApp() });
    assert.equal(inUrl.status, 401);
    const upload = await send(server.port, APP_HOST, "/storage", { method: "POST", body: "signed-in bytes", headers: fromApp({ authorization: `Bearer ${token}`, "content-type": "text/plain" }) });
    assert.equal(upload.status, 201, upload.text);
    const { key } = JSON.parse(upload.text) as { key: string };
    const download = await send(server.port, APP_HOST, `/storage/${key}?nook_token=${token}`);
    assert.equal(download.status, 200);
    assert.equal(download.text, "signed-in bytes");
});

test("a guest cannot upload unless NOOK_ALLOW_GUEST_UPLOADS is on", async () => {
    const guestUpload = async (port: number) => {
        const session = await send(port, APP_HOST, "/__nook/auth/session", { method: "POST", headers: fromApp() });
        const cookie = ([] as string[]).concat(session.headers["set-cookie"] ?? [])[0]?.split(";")[0] ?? "";
        assert.match(cookie, /^__Host-nook_guest_/);
        return send(port, APP_HOST, "/storage", { method: "POST", body: "guest bytes", headers: fromApp({ cookie, "content-type": "text/plain" }) });
    };
    const refused = await guestUpload(server.port);
    assert.equal(refused.status, 403, refused.text);
    assert.match(refused.text, /Uploads need a signed-in account/);
    const { running } = await startWith([signInStandIn, appsModule], { NOOK_ALLOW_GUEST_UPLOADS: "true" });
    try {
        const allowed = await guestUpload(running.port);
        assert.equal(allowed.status, 201, allowed.text);
    }
    finally {
        await running.stop();
    }
});

test("one client address starts at most 100 guest sessions per window", async () => {
    const { running } = await startWith([signInStandIn, appsModule], { NOOK_TRUSTED_PROXY: "true" });
    try {
        const startGuest = (address: string) => send(running.port, APP_HOST, "/__nook/auth/session", { method: "POST", headers: fromApp({ "x-forwarded-for": address }) });
        for (let index = 0; index < 100; index += 1) {
            assert.equal((await startGuest("203.0.113.9")).status, 200);
        }
        const refused = await startGuest("203.0.113.9");
        assert.equal(refused.status, 429, refused.text);
        assert.equal(refused.headers["set-cookie"], undefined);
        const page = await send(running.port, APP_HOST, "/", { headers: { accept: "text/html", "sec-fetch-dest": "document", "sec-fetch-mode": "navigate", "sec-fetch-site": "none", "x-forwarded-for": "203.0.113.9" } });
        assert.equal(page.status, 200);
        assert.equal(page.headers["set-cookie"], undefined);
        assert.equal((await startGuest("198.51.100.7")).status, 200);
    }
    finally {
        await running.stop();
    }
});

test("the app host accepts the sign-in providers it is given, not a fixed list", async () => {
    const { running } = await startWith([signInStandIn, createAppsModule({ providers: ["local", "other"] })]);
    try {
        const answer = await send(running.port, APP_HOST, "/__nook/auth/session", { method: "POST", headers: fromApp({ authorization: `Bearer ${identityToken({ nook_provider: "other" })}` }) });
        assert.equal(answer.status, 200, answer.text);
        assert.equal((JSON.parse(answer.text) as { auth: { provider: string } }).auth.provider, "other");
    }
    finally {
        await running.stop();
    }
});

test("with no sign-in service, a token is answered as unavailable, never as signed out", async () => {
    const { running } = await startWith([appsModule]);
    try {
        const answer = await send(running.port, APP_HOST, "/__nook/auth/session", { method: "POST", headers: fromApp({ authorization: `Bearer ${identityToken()}` }) });
        assert.equal(answer.status, 503);
        const guest = await send(running.port, APP_HOST, "/__nook/auth/session", { method: "POST", headers: fromApp() });
        assert.equal(guest.status, 200);
    }
    finally {
        await running.stop();
    }
});
