// Fixture apps, a WebSocket test client, and a signed-in identity stand-in
// for the dev area tests.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { request, type IncomingHttpHeaders } from "node:http";
import { dirname, join } from "node:path";
import { WebSocket, type ClientOptions } from "ws";
import { tempRoot } from "../helpers/guard.ts";
import { installStandIn, jsonResponse, type RecordedRequest } from "../helpers/fetch.ts";

// `nook dev` writes `.nook/build/<id>` under the cwd its CLI modules first
// loaded in. Tests load them here so builds stay inside the temp dir.
export const workspace: string = mkdtempSync(join(tempRoot, "dev-workspace-"));

// Load built modules with the workspace as cwd, then restore cwd. The forked
// action worker inherits `--import ./tests/helpers/guard.ts`, which resolves
// against the cwd at fork time, so the cwd must be the rebuild root again.
export async function loadInWorkspace<T>(load: () => Promise<T>): Promise<T> {
    const back = process.cwd();
    process.chdir(workspace);
    try {
        return await load();
    }
    finally {
        process.chdir(back);
    }
}

export function writeFiles(dir: string, files: Record<string, string>): void {
    for (const [path, contents] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), contents);
    }
}

export function writeApp(files: Record<string, string>): string {
    const dir = mkdtempSync(join(workspace, "app-"));
    writeFiles(dir, files);
    return dir;
}

export const fixtureClient = `import { useState } from "preact/hooks";
export function App() {
  const [count] = useState(1);
  return <p class="p-2 text-red-500">Hello {count}</p>;
}
`;

export const fixtureServer = `import { action, app, endpoint, json, mutation, query, string, table } from "nook/server";
import { shout } from "./lib";

export default app({
  name: "Dev Fixture",
  schema: { notes: table({ text: string() }) },
  queries: {
    list: query(async (ctx) => (await ctx.db.notes.withIndex("by_creation").collect()).map((note) => note.text)),
    whoami: query(async (ctx) => ctx.auth.userId),
    greeting: query(async (ctx) => ctx.env.GREETING ?? null),
    fail: query(async () => { throw new Error("query exploded"); })
  },
  mutations: {
    add: mutation(async (ctx, value: string) => {
      ctx.log.info("added note", { value });
      const row = await ctx.db.notes.insert({ text: shout(value) });
      return row.text;
    })
  },
  actions: {
    count: action(async (ctx, label: string) => {
      const notes = await ctx.db.notes.withIndex("by_creation").collect();
      ctx.log.warn("counted notes", { label });
      return { count: notes.length, greeting: ctx.env.GREETING ?? null, label, user: ctx.auth.userId };
    }),
    explode: action(async () => { throw new Error("action exploded"); }),
    spin: action(async () => { let total = 0; for (let i = 0; i < 1e11; i += 1) { total += i; } return total; })
  },
  endpoints: {
    hello: endpoint({ method: "GET", path: "/api/hello" }, async (ctx, req) => ({
      cookie: req.headers.get("cookie"),
      method: req.method,
      path: req.path,
      q: req.query.get("q"),
      token: req.query.get("nook_token"),
      tokenHeader: req.headers.get("x-nook-token"),
      user: ctx.auth.userId
    })),
    addNote: endpoint({ method: "POST", path: "/api/notes" }, async (ctx, req) => {
      const body = await req.json<{ text: string }>();
      await ctx.db.notes.insert({ text: body.text });
      return json({ ok: true }, { status: 201, headers: { "X-Note": "added" } });
    }),
    plain: endpoint({ method: "GET", path: "/api/plain" }, async () => "plain text"),
    empty: endpoint({ method: "GET", path: "/api/empty" }, async () => null),
    raw: endpoint({ method: "GET", path: "/api/raw" }, async () => new Response("raw body", {
      status: 202,
      headers: { "Cache-Control": "public, max-age=60", "Set-Cookie": "nook_guest_abc123=stolen", "X-Custom": "yes" }
    })),
    broken: endpoint({ method: "GET", path: "/api/broken" }, async () => { throw new Error("endpoint exploded"); })
  }
});
`;

export const fixtureLib = `export function shout(value: string): string {
  return value.toUpperCase();
}
`;

export function fixtureFiles(extra: Record<string, string> = {}): Record<string, string> {
    return {
        "client/index.tsx": fixtureClient,
        "server/index.ts": fixtureServer,
        "server/lib.ts": fixtureLib,
        ...extra
    };
}

export type Frame = Record<string, unknown> & { op?: string };

export type TestSocket = {
    frames: Frame[];
    ws: WebSocket;
    close(): Promise<void>;
    send(frame: unknown): void;
    /** The next frame not yet taken that matches, waiting for it to arrive. */
    take(match: (frame: Frame) => boolean, timeoutMs?: number): Promise<Frame>;
};

export function openSocket(url: string, options: ClientOptions & { protocol?: string } = {}): Promise<TestSocket> {
    const { protocol, ...clientOptions } = options;
    const ws = protocol ? new WebSocket(url, protocol, clientOptions) : new WebSocket(url, clientOptions);
    const frames: Frame[] = [];
    const taken = new Set<Frame>();
    const waiters = new Set<() => void>();
    ws.on("message", (raw) => {
        frames.push(JSON.parse(String(raw)) as Frame);
        for (const wake of waiters) wake();
    });
    const socket: TestSocket = {
        frames,
        ws,
        close() {
            if (ws.readyState === WebSocket.CLOSED) return Promise.resolve();
            return new Promise((resolve) => {
                ws.once("close", () => resolve());
                ws.close();
            });
        },
        send(frame) {
            ws.send(typeof frame === "string" ? frame : JSON.stringify(frame));
        },
        take(match, timeoutMs = 10_000) {
            return new Promise((resolve, reject) => {
                const check = () => {
                    const frame = frames.find((candidate) => !taken.has(candidate) && match(candidate));
                    if (!frame) return false;
                    taken.add(frame);
                    waiters.delete(wake);
                    clearTimeout(timer);
                    resolve(frame);
                    return true;
                };
                const wake = () => { check(); };
                const timer = setTimeout(() => {
                    waiters.delete(wake);
                    reject(new Error(`No matching frame within ${timeoutMs}ms. Received: ${JSON.stringify(frames)}`));
                }, timeoutMs);
                if (!check()) waiters.add(wake);
            });
        }
    };
    return new Promise((resolve, reject) => {
        ws.once("open", () => resolve(socket));
        ws.once("error", reject);
    });
}

export const op = (name: string, id?: unknown) => (frame: Frame): boolean =>
    frame.op === name && (id === undefined || frame.id === id);

export const AUTH_BASE_URL = "https://auth.nook.test";
export const STABLE_SUBJECT = "usr_devtestsubject0001";

export type IdentityStandIn = {
    requests: RecordedRequest[];
    /** What /session/check answers; flip it to model a revoked session or an outage. */
    session: { status: "active" | "revoked" | "down" };
    restore(): void;
    token(origin: string, overrides?: Record<string, unknown>): Promise<string>;
};

// One signing key per test process: auth.ts caches the JWKS per auth base URL
// and refetches it at most every 30 seconds, so a second key would not verify.
let signingKey: Promise<{ pair: CryptoKeyPair; x: string; y: string }> | undefined;
function processSigningKey(): Promise<{ pair: CryptoKeyPair; x: string; y: string }> {
    signingKey ??= (async () => {
        const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
        const exported = await crypto.subtle.exportKey("jwk", pair.publicKey);
        return { pair, x: exported.x ?? "", y: exported.y ?? "" };
    })();
    return signingKey;
}

// A local stand-in for the auth service: a JWKS document, ES256 identity
// tokens signed with a throwaway key, and the revocation check. It models the
// contract `auth.ts` verifies, not the server's sign-in service.
export async function installIdentityStandIn(): Promise<IdentityStandIn> {
    const { pair, x, y } = await processSigningKey();
    const kid = "dev-test-key";
    const jwks = { keys: [{ alg: "ES256", crv: "P-256", kid, kty: "EC", use: "sig", x, y }] };
    const session: IdentityStandIn["session"] = { status: "active" };
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const standIn = installStandIn((request) => {
        if (request.url.origin !== AUTH_BASE_URL) return undefined;
        if (request.url.pathname === "/.well-known/jwks.json" && request.method === "GET") {
            return jsonResponse(jwks);
        }
        if (request.url.pathname === "/session/check" && request.method === "POST") {
            if (session.status === "down") {
                return new Response("unavailable", { status: 503 });
            }
            if (session.status === "revoked") {
                return jsonResponse({ reason: "revoked", status: "login_required" }, { status: 401 });
            }
            return jsonResponse({ aliases: ["local:ps_pairwise0001"], status: "active", subject: `local:${STABLE_SUBJECT}` });
        }
        return new Response("not found", { status: 404 });
    });
    return {
        requests: standIn.requests,
        session,
        restore: standIn.restore,
        async token(origin, overrides = {}) {
            const header = encode({ alg: "ES256", kid, typ: "JWT" });
            const claims = encode({
                aud: `origin:${origin}`,
                email: "ada@example.test",
                email_verified: true,
                exp: Math.floor(Date.now() / 1000) + 3600,
                identity_version: 2,
                iss: AUTH_BASE_URL,
                nook_provider: "local",
                nook_sub: STABLE_SUBJECT,
                name: "Ada",
                pairwise_sub: "ps_pairwise0001",
                sid: "sess_dev0001",
                ...overrides
            });
            const signature = await crypto.subtle.sign({ hash: "SHA-256", name: "ECDSA" }, pair.privateKey, Buffer.from(`${header}.${claims}`));
            return `${header}.${claims}.${Buffer.from(signature).toString("base64url")}`;
        }
    };
}

export type RawResponse = { body: string; headers: IncomingHttpHeaders; status: number };

// node:http sends headers exactly as given; fetch adds its own Sec-Fetch-Mode.
export function rawRequest(url: string, { headers = {}, method = "GET" }: { headers?: Record<string, string>; method?: string } = {}): Promise<RawResponse> {
    return new Promise((resolve, reject) => {
        const req = request(url, { headers, method }, (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => resolve({ body: Buffer.concat(chunks).toString("utf8"), headers: res.headers, status: res.statusCode ?? 0 }));
        });
        req.on("error", reject);
        req.end();
    });
}

export async function waitFor<T>(read: () => T | undefined | Promise<T | undefined>, timeoutMs = 10_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const value = await read();
        if (value !== undefined) return value;
        if (Date.now() > deadline) throw new Error(`Condition not met within ${timeoutMs}ms.`);
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
}
