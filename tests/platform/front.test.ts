// The HTTP front, through startPlatformServer with modules registered by the test, the way later units register theirs.
import assert from "node:assert/strict";
import { connect } from "node:net";
import { join } from "node:path";
import { describe, test } from "node:test";
import { endBrowserSession, readBrowserSession, startBrowserSession } from "../../dist/platform/browser-session.js";
import { parseConfig } from "../../dist/platform/config.js";
import { clearHostCookie, hostCookie, isSameOriginRequest, readHostCookie } from "../../dist/platform/cookies.js";
import { prepareDataDir } from "../../dist/platform/data-dir.js";
import { HttpError, json, readJson } from "../../dist/platform/http.js";
import { createLogger } from "../../dist/platform/log.js";
import type { AppHost, AppTarget, PlatformModule, PlatformServices } from "../../dist/platform/module.js";
import { startPlatformServer, type RunningPlatform } from "../../dist/platform/serve.js";
import { openPlatformDatabase } from "../../dist/platform/sqlite-stores.js";
import { http, makeTempDir } from "./helpers.ts";

const owner = { NOOK_OWNER_LOGIN: "robin", NOOK_OWNER_PASSWORD: "a long enough secret" };

type Started = RunningPlatform & { logs: Record<string, unknown>[] };

async function start(modules: PlatformModule[], settings: Record<string, string> = {}, dataDir = join(makeTempDir(), "data")): Promise<Started> {
    const logs: Record<string, unknown>[] = [];
    const config = parseConfig({ NOOK_PUBLIC_URL: "https://nook.example.test", NOOK_APP_URL_TEMPLATE: "https://{app}-nook.example.test", NOOK_DATA_DIR: dataDir, NOOK_PORT: "0", ...settings });
    const running = await startPlatformServer({ config, env: { ...owner }, modules, log: createLogger((line) => logs.push(JSON.parse(line) as Record<string, unknown>)), stopGraceMs: 2000 });
    return Object.assign(running, { logs });
}

const echo: PlatformModule = {
    name: "echo",
    setup: () => ({
        routes: {
            console: [
                { method: "GET", path: "/items/{id}", handler: ({ params, url, origin }) => json({ route: "param", params, url: url.href, origin }) },
                { method: "GET", path: "/items/new", handler: () => json({ route: "static" }) },
                { method: "GET", path: "/files/*", handler: ({ params }) => json({ route: "rest", rest: params["*"] }) },
                { method: "POST", path: "/items", maxBodyBytes: 32, handler: async ({ request }) => json({ received: await readJson(request) }, { status: 201 }) },
                { method: "PUT", path: "/teapot", handler: () => { throw new HttpError(418, "I am a teapot.", { bucket: "tea" }); } },
                { method: "GET", path: "/boom", handler: () => { throw new Error("secret detail /data/platform.sqlite"); } },
                {
                    method: "GET",
                    path: "/cookies",
                    handler: ({ request }) => {
                        const headers = new Headers({ "content-security-policy": "default-src 'self'" });
                        headers.append("set-cookie", hostCookie("session", "abc123", { maxAgeSeconds: 60 }));
                        headers.append("set-cookie", clearHostCookie("old"));
                        return new Response(JSON.stringify({ seen: readHostCookie(request, "session") }), { headers });
                    }
                }
            ],
            api: [{ method: "GET", path: "/v1/ping", handler: ({ origin }) => json({ origin }) }]
        }
    })
};

describe("route registration and dispatch", () => {
    test("matches params, wildcards and statics, preferring the most specific route", async () => {
        const server = await start([echo]);
        try {
            const param = await http(server.port, "nook.example.test", "/items/a%20b?x=1");
            assert.deepEqual(JSON.parse(param.body), { route: "param", params: { id: "a b" }, url: "https://nook.example.test/items/a%20b?x=1", origin: "https://nook.example.test" });
            assert.deepEqual(JSON.parse((await http(server.port, "nook.example.test", "/items/new")).body), { route: "static" });
            assert.deepEqual(JSON.parse((await http(server.port, "nook.example.test", "/files/a/b.txt")).body), { route: "rest", rest: "a/b.txt" });
            assert.equal((await http(server.port, "nook.example.test", "/items/a/b")).status, 404);
            assert.equal((await http(server.port, "nook.example.test", "/items/")).status, 404);
            const head = await http(server.port, "nook.example.test", "/items/new", { method: "HEAD" });
            assert.equal(head.status, 200);
            assert.equal(head.body, "");
        }
        finally {
            await server.stop();
        }
    });

    test("answers 405 with Allow, 413 past the body limit, the status of an HttpError, and 400 for bad JSON", async () => {
        const server = await start([echo]);
        try {
            const wrongMethod = await http(server.port, "nook.example.test", "/items", { method: "DELETE" });
            assert.equal(wrongMethod.status, 405);
            assert.equal(wrongMethod.headers.allow, "POST");
            const created = await http(server.port, "nook.example.test", "/items", { method: "POST", body: "{\"a\":1}", headers: { "content-type": "application/json" } });
            assert.equal(created.status, 201);
            assert.deepEqual(JSON.parse(created.body), { received: { a: 1 } });
            const tooLarge = await http(server.port, "nook.example.test", "/items", { method: "POST", body: JSON.stringify({ text: "x".repeat(64) }) });
            assert.equal(tooLarge.status, 413);
            assert.deepEqual(JSON.parse(tooLarge.body), { error: "The request body is too large." });
            const badJson = await http(server.port, "nook.example.test", "/items", { method: "POST", body: "{" });
            assert.equal(badJson.status, 400);
            const teapot = await http(server.port, "nook.example.test", "/teapot", { method: "PUT" });
            assert.equal(teapot.status, 418);
            assert.deepEqual(JSON.parse(teapot.body), { error: "I am a teapot.", bucket: "tea" });
        }
        finally {
            await server.stop();
        }
    });

    test("errors the front answers for a cross-origin route carry that route's CORS headers", async () => {
        const app = "https://notes-nook.example.test";
        const cors = (origin: string | null): Record<string, string> => origin === app ? { "access-control-allow-origin": origin, vary: "origin" } : { vary: "origin" };
        const crossOrigin: PlatformModule = {
            name: "cross-origin",
            setup: () => ({
                routes: {
                    signIn: [
                        { method: "POST", path: "/x/items", maxBodyBytes: 8, cors, handler: () => json({}, { headers: cors(app) }) },
                        { method: "GET", path: "/x/boom", cors, handler: () => { throw new Error("boom"); } },
                        { method: "GET", path: "/x/teapot", cors, handler: () => { throw new HttpError(418, "I am a teapot."); } }
                    ]
                }
            })
        };
        const server = await start([crossOrigin]);
        try {
            const send = (path: string, method = "GET", body?: string, origin = app) => http(server.port, "nook.example.test", path, { method, body, headers: { origin } });
            for (const [path, method, body, status] of [["/x/items", "POST", "x".repeat(64), 413], ["/x/items", "DELETE", undefined, 405], ["/x/boom", "GET", undefined, 500], ["/x/teapot", "GET", undefined, 418]] as const) {
                const answer = await send(path, method, body);
                assert.equal(answer.status, status, `${method} ${path}`);
                assert.equal(answer.headers["access-control-allow-origin"], app, `${method} ${path}`);
                assert.equal(answer.headers.vary, "origin", `${method} ${path}`);
            }
            assert.equal((await send("/x/boom", "GET", undefined, "https://evil.example.test")).headers["access-control-allow-origin"], undefined);
        }
        finally {
            await server.stop();
        }
    });

    test("an unexpected error gets an opaque body; the detail goes to the log with the request id", async () => {
        const server = await start([echo]);
        try {
            const boom = await http(server.port, "nook.example.test", "/boom");
            assert.equal(boom.status, 500);
            const body = JSON.parse(boom.body) as { error: string; requestId: string };
            assert.deepEqual(Object.keys(body), ["error", "requestId"]);
            assert.equal(boom.body.includes("secret detail"), false);
            assert.equal(boom.headers["x-request-id"], body.requestId);
            const logged = server.logs.find((line) => line.msg === "request failed");
            assert.equal(logged?.requestId, body.requestId);
            assert.match(JSON.stringify(logged?.error), /secret detail/);
        }
        finally {
            await server.stop();
        }
    });

    test("baseline security headers go on every response, and a route can set its own policy and several cookies", async () => {
        const server = await start([echo]);
        try {
            for (const [host, path] of [["nook.example.test", "/items/new"], ["nook.example.test", "/missing"], ["nook.example.test", "/boom"], ["elsewhere.example.test", "/"]]) {
                const response = await http(server.port, host, path);
                assert.equal(response.headers["x-content-type-options"], "nosniff", `${host}${path}`);
                assert.equal(response.headers["x-frame-options"], "DENY");
                assert.equal(response.headers["referrer-policy"], "no-referrer");
                assert.equal(response.headers["cache-control"], "no-store");
                assert.match(String(response.headers["content-security-policy"]), /^default-src 'none'/);
            }
            const cookies = await http(server.port, "nook.example.test", "/cookies", { headers: { cookie: "other=1; __Host-session=xyz; session=wrong" } });
            assert.deepEqual(JSON.parse(cookies.body), { seen: "xyz" });
            assert.equal(cookies.headers["content-security-policy"], "default-src 'self'");
            assert.deepEqual(cookies.headers["set-cookie"], [
                "__Host-session=abc123; Path=/; Secure; SameSite=Lax; HttpOnly; Max-Age=60",
                "__Host-old=; Path=/; Secure; SameSite=Lax; HttpOnly; Max-Age=0"
            ]);
        }
        finally {
            await server.stop();
        }
    });

    test("routes belong to their origin's host, and /healthz is answered on platform and unknown hosts", async () => {
        const server = await start([echo], { NOOK_CONTROL_API_URL: "https://api.example.test" });
        try {
            assert.deepEqual(JSON.parse((await http(server.port, "api.example.test", "/v1/ping")).body), { origin: "https://api.example.test" });
            assert.equal((await http(server.port, "nook.example.test", "/v1/ping")).status, 404);
            assert.equal((await http(server.port, "api.example.test", "/items/new")).status, 404);
            assert.equal((await http(server.port, "API.Example.Test.", "/v1/ping")).status, 200);
            for (const host of ["nook.example.test", "api.example.test", "127.0.0.1"]) {
                assert.equal((await http(server.port, host, "/healthz")).status, 200, host);
            }
            for (const path of ["//evil.example.test/v1/ping", "/\\evil.example.test/v1/ping", "/./\\evil.example.test/v1/ping"]) {
                assert.equal((await http(server.port, "nook.example.test", path)).status, 400, path);
            }
        }
        finally {
            await server.stop();
        }
    });

    test("the proxy check answers with the headers it lists: the platform's on its hosts, a stored SVG's on any app host", async () => {
        const server = await start([echo], { NOOK_CONTROL_API_URL: "https://api.example.test" });
        try {
            const checked = async (host: string) => {
                const response = await http(server.port, host, "/__nook/proxy-check");
                assert.equal(response.status, 200, host);
                const body = JSON.parse(response.body) as { headers: Record<string, string>; appCheck?: string };
                for (const [name, value] of Object.entries(body.headers)) {
                    assert.equal(response.headers[name], value, `${host} ${name}`);
                }
                return body;
            };
            for (const host of ["nook.example.test", "api.example.test"]) {
                const platform = await checked(host);
                assert.equal(platform.headers["x-frame-options"], "DENY");
                assert.equal(platform.headers["content-security-policy"], "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
                assert.equal(platform.appCheck, "https://proxy-check-nook.example.test/__nook/proxy-check");
            }
            assert.deepEqual(await checked("proxy-check-nook.example.test"), {
                headers: {
                    "content-disposition": "attachment",
                    "content-security-policy": "default-src 'none'; sandbox",
                    "referrer-policy": "strict-origin-when-cross-origin",
                    "x-content-type-options": "nosniff"
                }
            });
            assert.equal((await http(server.port, "elsewhere.example.test", "/__nook/proxy-check")).status, 404);
        }
        finally {
            await server.stop();
        }
    });

    test("two modules registering the same route on one host stop start-up and leave nothing locked", async () => {
        const dataDir = join(makeTempDir(), "data");
        const clash: PlatformModule = { name: "clash", setup: () => ({ routes: { signIn: [{ method: "GET", path: "/items/{other}", handler: () => json({}) }] } }) };
        await assert.rejects(start([echo, clash], {}, dataDir), /Modules echo and clash both register GET \/items\/\{other\} on nook\.example\.test/);
        const healthz: PlatformModule = { name: "health", setup: () => ({ routes: { console: [{ method: "GET", path: "/healthz", handler: () => json({}) }] } }) };
        await assert.rejects(start([healthz], {}, dataDir), /answers itself/);
        const separate = await start([echo, clash], { NOOK_SIGN_IN_URL: "https://login.example.test" }, dataDir);
        await separate.stop();
    });

    test("a route that takes a body above the request limit without checking who may send it first stops start-up", async () => {
        const large = (admit?: () => void): PlatformModule => ({ name: "large", setup: () => ({ routes: { api: [{ method: "PUT", path: "/upload", maxBodyBytes: 64 * 1024 + 1, admit, handler: () => json({}) }] } }) });
        await assert.rejects(start([large()]), /Module large lets PUT \/upload take a body above the request limit/);
        const admitted = await start([large(() => undefined)]);
        await admitted.stop();
    });
});

describe("app hosts", () => {
    test("the server, not a module, chooses where apps keep their data, and hands every module the same storage", async () => {
        let seen: PlatformServices["apps"] | undefined;
        const probe: PlatformModule = { name: "probe", setup: (services) => { seen = services.apps; return {}; } };
        const server = await start([probe]);
        try {
            assert.equal(seen, server.services.apps);
            assert.deepEqual(Object.entries(seen!).map(([part, value]) => [part, (value as object).constructor.name]), [["databases", "SqliteAppStore"], ["files", "DiskStorageProvider"], ["artifacts", "ArtifactStore"], ["logs", "AppLogStore"]]);
        }
        finally {
            await server.stop();
        }
    });

    function recordingHost() {
        const seen: { kind: string; target: AppTarget; url?: string }[] = [];
        let closed = 0;
        const host: AppHost = {
            async request(req, res, target) {
                seen.push({ kind: "request", target, url: req.url });
                res.writeHead(200, { "content-type": "text/plain", "x-frame-options": "SAMEORIGIN" });
                res.end(`app ${target.app.slug}`);
            },
            upgrade(_req, socket, _head, target) {
                seen.push({ kind: "upgrade", target });
                socket.end("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n");
            },
            async close() {
                closed += 1;
            }
        };
        return { host, seen, closed: () => closed };
    }

    test("a registered app's host goes to the app host with its canonical origin; others get 404", async () => {
        const recording = recordingHost();
        let services: PlatformServices | undefined;
        const runtime: PlatformModule = { name: "runtime", setup: (given) => { services = given; return { appHost: recording.host }; } };
        const server = await start([runtime]);
        try {
            const robin = services!.identity.findAccountByLogin("robin")!;
            const app = services!.platform.createApp({ ownerId: robin.id, slug: "notes", name: "Notes" });
            const response = await http(server.port, "notes-nook.example.test", "/healthz?x=1");
            assert.equal(response.body, "app notes");
            assert.equal(response.headers["x-frame-options"], "SAMEORIGIN");
            assert.equal(response.headers["x-content-type-options"], "nosniff");
            assert.equal(response.headers["content-security-policy"], undefined);
            assert.deepEqual(recording.seen, [{ kind: "request", target: { app, origin: "https://notes-nook.example.test", clientAddress: "127.0.0.1" }, url: "/healthz?x=1" }]);
            assert.equal((await http(server.port, "todo-nook.example.test", "/")).status, 404);
            assert.equal(recording.seen.length, 1);
        }
        finally {
            await server.stop();
        }
        assert.equal(recording.closed(), 1);
    });

    test("WebSocket upgrades reach the app host only for a registered app", async () => {
        const recording = recordingHost();
        let services: PlatformServices | undefined;
        const server = await start([{ name: "runtime", setup: (given) => { services = given; return { appHost: recording.host }; } }]);
        const upgrade = (host: string) => new Promise<string>((resolve, reject) => {
            const socket = connect(server.port, "127.0.0.1", () => {
                socket.write(`GET /__nook/ws HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
            });
            let data = "";
            socket.setEncoding("utf8").on("data", (chunk: string) => { data += chunk; });
            socket.on("end", () => resolve(data.split("\r\n")[0]));
            socket.on("error", reject);
        });
        try {
            const robin = services!.identity.findAccountByLogin("robin")!;
            services!.platform.createApp({ ownerId: robin.id, slug: "notes", name: "Notes" });
            assert.equal(await upgrade("notes-nook.example.test"), "HTTP/1.1 101 Switching Protocols");
            assert.equal(await upgrade("nook.example.test"), "HTTP/1.1 404 Not Found");
            assert.equal(await upgrade("other-nook.example.test"), "HTTP/1.1 404 Not Found");
            assert.deepEqual(recording.seen.map(({ kind, target }) => [kind, target.app.slug]), [["upgrade", "notes"]]);
        }
        finally {
            await server.stop();
        }
    });

    test("only one module may serve app hosts", async () => {
        const one: PlatformModule = { name: "one", setup: () => ({ appHost: recordingHost().host }) };
        const two: PlatformModule = { name: "two", setup: () => ({ appHost: recordingHost().host }) };
        await assert.rejects(start([one, two]), /Module two provides an app host, but another module already does/);
    });
});

describe("stopping", () => {
    test("finishes a request in flight, refuses new connections, closes modules, and frees the data directory", async () => {
        const dataDir = join(makeTempDir(), "data");
        let release!: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        let entered!: () => void;
        const inHandler = new Promise<void>((resolve) => { entered = resolve; });
        let closed = false;
        const slow: PlatformModule = {
            name: "slow",
            setup: () => ({
                routes: { console: [{ method: "POST", path: "/slow", handler: async () => { entered(); await held; return json({ done: true }); } }] },
                close: () => { closed = true; }
            })
        };
        const server = await start([slow], {}, dataDir);
        const pending = http(server.port, "nook.example.test", "/slow", { method: "POST", body: "{}" });
        await inHandler;
        let stopped = false;
        const stopping = server.stop().then(() => { stopped = true; });
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.equal(stopped, false);
        await assert.rejects(http(server.port, "nook.example.test", "/healthz"), /ECONNREFUSED/);
        release();
        const response = await pending;
        assert.equal(response.status, 200);
        assert.deepEqual(JSON.parse(response.body), { done: true });
        await stopping;
        assert.equal(closed, true);
        assert.throws(() => server.services.platform.ping());
        const again = await start([], {}, dataDir);
        await again.stop();
    });
});

describe("stopping with a socket nobody closes", () => {
    test("still closes the databases and frees the data directory", async () => {
        const dataDir = join(makeTempDir(), "data");
        let services: PlatformServices | undefined;
        const leaky: AppHost = { async request() {}, upgrade(_req, socket) { socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n"); }, async close() {} };
        const server = await start([{ name: "leaky", setup: (given) => { services = given; return { appHost: leaky }; } }], {}, dataDir);
        services!.platform.createApp({ ownerId: services!.identity.findAccountByLogin("robin")!.id, slug: "notes", name: "Notes" });
        const socket = connect(server.port, "127.0.0.1");
        socket.on("error", () => undefined);
        await new Promise<void>((resolve) => {
            socket.write("GET /ws HTTP/1.1\r\nHost: notes-nook.example.test\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n");
            socket.once("data", () => resolve());
        });
        const started = Date.now();
        await server.stop();
        assert.ok(Date.now() - started < 5000);
        assert.ok(server.logs.some((line) => line.msg === "connections still open after the modules closed; closing the databases anyway"));
        assert.throws(() => server.services.platform.ping());
        socket.destroy();
        const again = await start([], {}, dataDir);
        await again.stop();
    });
});

describe("the same-origin check", () => {
    const origin = "https://nook.example.test";
    const request = (method: string, headers: Record<string, string>) => new Request(`${origin}/x`, { method, headers });
    test("requires Sec-Fetch-Site: same-origin and, when present, the exact Origin", () => {
        assert.equal(isSameOriginRequest(request("POST", { origin, "sec-fetch-site": "same-origin" }), origin), true);
        assert.equal(isSameOriginRequest(request("GET", { "sec-fetch-site": "same-origin" }), origin), true);
        assert.equal(isSameOriginRequest(request("POST", { "sec-fetch-site": "same-origin" }), origin), false);
        assert.equal(isSameOriginRequest(request("POST", { origin: "https://notes-nook.example.test", "sec-fetch-site": "same-origin" }), origin), false);
        assert.equal(isSameOriginRequest(request("POST", { origin, "sec-fetch-site": "same-site" }), origin), false);
        assert.equal(isSameOriginRequest(request("GET", {}), origin), false);
        assert.equal(isSameOriginRequest(request("GET", { origin: "null", "sec-fetch-site": "same-origin" }), origin), false);
    });

    test("the browser session cookie names its account until it is ended or expires", () => {
        const database = openPlatformDatabase(prepareDataDir(join(makeTempDir(), "data")));
        try {
            const account = database.identity.createAccount({ login: "robin", role: "owner" });
            const { setCookie } = startBrowserSession(database.identity, account.id);
            assert.match(setCookie, /^__Host-nook_session=[A-Za-z0-9_-]{43}; Path=\/; Secure; SameSite=Lax; HttpOnly; Max-Age=2592000$/);
            const withCookie = new Request(`${origin}/`, { headers: { cookie: setCookie.split(";")[0] } });
            assert.equal(readBrowserSession(database.identity, withCookie)?.account.id, account.id);
            assert.equal(readBrowserSession(database.identity, withCookie, Date.now() + 31 * 86_400_000), null);
            assert.equal(readBrowserSession(database.identity, new Request(`${origin}/`, { headers: { cookie: "__Host-nook_session=forged" } })), null);
            assert.equal(endBrowserSession(database.identity, withCookie), "__Host-nook_session=; Path=/; Secure; SameSite=Lax; HttpOnly; Max-Age=0");
            assert.equal(readBrowserSession(database.identity, withCookie), null);
        }
        finally {
            database.close();
        }
    });

    test("cookie helpers refuse names and values that would break the header", () => {
        assert.throws(() => hostCookie("bad name", "v"), /Invalid cookie name/);
        assert.throws(() => hostCookie("ok", "a;b"), /URL-safe/);
        assert.equal(hostCookie("ok", "v", { sameSite: "Strict", httpOnly: false }), "__Host-ok=v; Path=/; Secure; SameSite=Strict");
        assert.equal(readHostCookie(new Request("https://nook.example.test/", { headers: { cookie: "__Host-ok=a;b" } }), "ok"), "a");
        assert.equal(readHostCookie(new Request("https://nook.example.test/"), "ok"), null);
        // Two cookies of one name mean someone planted one; trust neither.
        for (const cookie of ["__Host-ok=a; __Host-ok=b", "__Host-ok=a; other=1; __Host-ok=a"]) {
            assert.equal(readHostCookie(new Request("https://nook.example.test/", { headers: { cookie } }), "ok"), null, cookie);
        }
    });
});
