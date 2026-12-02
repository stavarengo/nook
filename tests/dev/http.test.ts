import assert from "node:assert/strict";
import packageManifest from "../../package.json" with { type: "json" };
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { after, before, test } from "node:test";
import { http } from "../platform/helpers.ts";
import { AUTH_BASE_URL, fixtureFiles, installIdentityStandIn, loadInWorkspace, openSocket, op, rawRequest, writeApp } from "./helpers.ts";

const dev = await loadInWorkspace(() => import("../../dist/cli/dev.js"));
const { startDevServer } = await import("../../dist/cli/dev/server.js");
const adapters = await import("../../dist/cli/dev/http-adapters.js");
const { html } = await import("../../dist/cli/dev/shell.js");
const { DEV_APP_LIMITS } = await import("../../dist/cli/dev/inspect.js");

type DevServer = Awaited<ReturnType<typeof startDevServer>>;
let server: DevServer;
let base: string;

function sha256(value: Buffer | string): string {
    return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

async function getJson(path: string, init?: RequestInit): Promise<{ body: unknown; headers: Headers; status: number }> {
    const res = await fetch(`${base}${path}`, init);
    return { body: await res.json(), headers: res.headers, status: res.status };
}

function asRecord(value: unknown): Record<string, unknown> {
    assert.ok(value && typeof value === "object" && !Array.isArray(value));
    return value as Record<string, unknown>;
}

before(async () => {
    server = await startDevServer({ appDir: writeApp(fixtureFiles()), appId: "http", port: 0, quiet: true, authBaseUrl: AUTH_BASE_URL });
    base = `http://127.0.0.1:${server.port}`;
});

after(async () => {
    await server.close();
});

test("the dev entry re-exports the server and HTTP helpers", () => {
    assert.equal(dev.startDevServer, startDevServer);
    assert.equal(dev.html, html);
    assert.equal(dev.readRequestBody, adapters.readRequestBody);
    assert.equal(typeof dev.dev, "function");
});

test("port 0 advertises the loopback address and port the server bound", () => {
    assert.ok(server.port > 0);
    assert.equal(server.host, "127.0.0.1");
    assert.equal(server.url, `http://127.0.0.1:${server.port}`);
    assert.equal(server.app.name, "Dev Fixture");
});

test("the app shell names the app and pins the client bundle hash", async () => {
    const client = await fetch(`${base}/client.js`);
    assert.equal(client.status, 200);
    assert.equal(client.headers.get("content-type"), "application/javascript; charset=utf-8");
    assert.equal(client.headers.get("cache-control"), "no-store");
    const bundle = Buffer.from(await client.arrayBuffer());
    assert.match(bundle.toString("utf8"), /Hello/);

    for (const path of ["/", "/index.html", "/auth/callback"]) {
        const res = await fetch(`${base}${path}`);
        assert.equal(res.status, 200, path);
        assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
        assert.equal(res.headers.get("cache-control"), "no-store");
        assert.equal(res.headers.get("set-cookie"), null);
        assert.equal(await res.text(), `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Dev Fixture</title>
  </head>
  <body>
    <div id="app"></div>
    <script>window.__NOOK_AUTH__ = {"allowGuestOverride":true,"authBaseUrl":"https://auth.nook.test","requireSignIn":false};</script>
    <script type="module" src="/client.js?v=${encodeURIComponent(sha256(bundle))}"></script>
  </body>
</html>`);
    }
});

test("a top-level navigation starts a guest session and ships it with the page", async () => {
    const navigation = { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate", "sec-fetch-site": "none" };
    const res = await rawRequest(`${base}/`, { headers: navigation });
    const cookie = res.headers["set-cookie"]?.[0] ?? "";
    assert.match(cookie, /^nook_guest_[a-f0-9]{24}=v1\.[^;]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=2592000; Expires=/);
    const page = res.body;
    const auth = page.match(/window\.__NOOK_AUTH__ = (\{.*\});<\/script>/);
    assert.ok(auth);
    const config = JSON.parse(auth[1] ?? "");
    assert.equal(config.session.auth.isGuest, true);
    assert.match(config.session.auth.userId, /^guest:/);

    const again = await rawRequest(`${base}/`, { headers: { ...navigation, cookie: cookie.split(";")[0] ?? "", "sec-fetch-site": "same-origin" } });
    assert.equal(again.headers["set-cookie"], undefined, "a verified session is reused");
    assert.ok(again.body.includes(`"userId":"${config.session.auth.userId}"`));
    const crossSite = await rawRequest(`${base}/`, { headers: { ...navigation, "sec-fetch-site": "cross-site" } });
    assert.equal(crossSite.headers["set-cookie"], undefined, "a cross-site navigation would not carry the cookie");
});

test("a request target that would name another host, once parsed, is refused", async () => {
    for (const path of ["//evil.example.test/api/hello", "//bad host/"]) {
        const res = await rawRequest(`${base}${path}`);
        assert.equal(res.status, 400, path);
        assert.ok(!res.body.includes("evil.example.test"), path);
    }
    // Sent as written: a URL in the client would turn the backslashes into slashes first.
    for (const path of ["/\\evil.example.test/api/hello", "/./\\evil.example.test/api/hello", "/\\[invalid", "http://evil.example.test/api/hello", "*"]) {
        const res = await http(Number(new URL(base).port), new URL(base).host, path);
        assert.equal(res.status, 400, path);
        assert.ok(!res.body.includes("evil.example.test"), path);
    }
});

test("client routes get the shell, other unknown paths get 404", async () => {
    const deep = await fetch(`${base}/notes/42`, { headers: { accept: "text/html,application/xhtml+xml" } });
    assert.equal(deep.status, 200);
    assert.match(await deep.text(), /<title>Dev Fixture<\/title>/);
    const noAccept = await fetch(`${base}/notes/43`, { headers: { accept: "" } });
    assert.equal(noAccept.status, 200);
    await noAccept.text();
    const json = await fetch(`${base}/notes/42`, { headers: { accept: "application/json" } });
    assert.equal(json.status, 404);
    assert.equal(await json.text(), "Not found");
    const reserved = await fetch(`${base}/__nook/nothing`, { headers: { accept: "text/html" } });
    assert.equal(reserved.status, 404);
    await reserved.text();
});

test("a read-only endpoint gets the request and the caller's identity", async () => {
    const signedOut = await getJson("/api/hello?q=1", { headers: { authorization: "Bearer not-checked-for-endpoints", cookie: "nook_guest_abc=1; theme=dark" } });
    assert.equal(signedOut.status, 200);
    assert.equal(signedOut.headers.get("content-type"), "application/json; charset=utf-8");
    assert.equal(signedOut.headers.get("cache-control"), null);
    assert.deepEqual(signedOut.body, { cookie: " theme=dark", method: "GET", path: "/api/hello", q: "1", token: null, tokenHeader: null, user: null });

    const guest = await getJson("/api/hello?nook_guest=Alice%20B");
    assert.equal(guest.headers.get("cache-control"), "private, no-store");
    assert.equal(asRecord(guest.body).user, "guest:alice-b");
});

test("a URL or header token that does not verify is rejected before the endpoint runs", async () => {
    const res = await getJson("/api/hello?nook_token=not-a-jwt");
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(res.body, { error: "The sign-in session is invalid. Sign in again." });
    const mismatch = await getJson("/api/hello?nook_token=one", { headers: { "x-nook-token": "two" } });
    assert.equal(mismatch.status, 401);
});

test("a signed-in token is verified against the auth stand-in and hidden from the endpoint", async () => {
    const identity = await installIdentityStandIn();
    try {
        const token = await identity.token(base);
        const res = await getJson("/api/hello", { headers: { "x-nook-token": token } });
        assert.equal(res.status, 200);
        assert.deepEqual(res.body, { cookie: null, method: "GET", path: "/api/hello", q: null, token: null, tokenHeader: null, user: "local:usr_devtestsubject0001" });
        const paths = identity.requests.map((request) => `${request.method} ${request.url.pathname}`);
        assert.ok(paths.includes("GET /.well-known/jwks.json"));
        assert.ok(paths.includes("POST /session/check"));
        const check = identity.requests.find((request) => request.url.pathname === "/session/check");
        assert.equal(check?.headers.get("authorization"), `Bearer ${token}`);
        assert.equal(check?.headers.get("origin"), base);

        // A valid token in the URL is refused: only private file downloads accept one.
        const inUrl = await getJson(`/api/hello?nook_token=${token}`, { headers: { "x-nook-token": token } });
        assert.equal(inUrl.status, 401);

        // A private file download is the one route that reads a token from the URL.
        const upload = asRecord((await getJson("/storage", { method: "POST", body: "signed-in bytes", headers: { "content-type": "text/plain", "x-nook-token": token } })).body);
        assert.match(String(upload.key), /^private\//);
        const download = await fetch(`${base}/storage/${upload.key}?nook_token=${token}`);
        assert.equal(download.status, 200);
        assert.equal(await download.text(), "signed-in bytes");
        const listed = asRecord((await getJson("/__nook/storage")).body).objects as Record<string, unknown>[];
        const own = listed.find((object) => object.key === upload.key);
        assert.equal(own?.uploaderId, "local:usr_devtestsubject0001");
        assert.equal((await fetch(`${base}/storage/${upload.key}`, { method: "DELETE", headers: { "x-nook-token": token } })).status, 204);

        const wrongAudience = await identity.token("http://elsewhere.test");
        const rejected = await getJson("/api/hello", { headers: { "x-nook-token": wrongAudience } });
        assert.equal(rejected.status, 401);

        identity.session.status = "revoked";
        const revoked = await getJson("/api/hello", { headers: { "x-nook-token": token } });
        assert.equal(revoked.status, 401);
        assert.deepEqual(revoked.body, { error: "The sign-in session is invalid. Sign in again." });

        identity.session.status = "down";
        const down = await getJson("/api/hello", { headers: { "x-nook-token": token } });
        assert.equal(down.status, 503);
        assert.deepEqual(down.body, { error: "Sign-in verification is temporarily unavailable. Try again." });
        const warning = server.logs.entries.findLast((entry) => entry.message === "sign-in verification failed");
        assert.deepEqual(warning?.data, { error: "Auth revocation check failed with status 503." });
    }
    finally {
        identity.session.status = "active";
        identity.restore();
    }
});

test("a writable endpoint commits and its response headers are cleaned", async () => {
    const created = await fetch(`${base}/api/notes?nook_guest=writer`, { method: "POST", body: JSON.stringify({ text: "from endpoint" }), headers: { "content-type": "application/json" } });
    assert.equal(created.status, 201);
    assert.equal(created.headers.get("x-note"), "added");
    assert.deepEqual(await created.json(), { ok: true });
    const dump = await getJson("/__nook/db");
    const notes = asRecord(asRecord(dump.body).tables).notes;
    assert.ok(Array.isArray(notes) && notes.some((row) => asRecord(row).text === "from endpoint"));

    const raw = await fetch(`${base}/api/raw`);
    assert.equal(raw.status, 202);
    assert.equal(raw.headers.get("x-custom"), "yes");
    assert.equal(raw.headers.get("set-cookie"), null, "a guest cookie set by app code is dropped");
    assert.equal(raw.headers.get("cache-control"), "public, max-age=60");
    assert.equal(await raw.text(), "raw body");
    const rawAsGuest = await fetch(`${base}/api/raw?nook_guest=bob`);
    assert.equal(rawAsGuest.headers.get("cache-control"), "private, no-store");
    await rawAsGuest.text();

    const plain = await fetch(`${base}/api/plain`);
    assert.equal(plain.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(await plain.text(), "plain text");
    const empty = await fetch(`${base}/api/empty`);
    assert.equal(empty.status, 204);
    assert.equal(await empty.text(), "");
    const broken = await fetch(`${base}/api/broken`);
    assert.equal(broken.status, 500);
    assert.equal(broken.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.match(await broken.text(), /^Error: endpoint exploded\n/);
});

test("the manifest describes the running build", async () => {
    const res = await fetch(`${base}/__nook/manifest`);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const text = await res.text();
    assert.ok(text.startsWith(`{\n  "actions": [`), "inspection JSON is indented by two spaces");
    const manifest = asRecord(JSON.parse(text));
    const bundle = Buffer.from(await (await fetch(`${base}/client.js`)).arrayBuffer());
    const database = asRecord(manifest.database);
    assert.equal(database.apiVersion, 1);
    assert.equal(database.indexCodecVersion, 1);
    assert.equal(database.fullScanWarning, false);
    assert.match(String(database.schemaHash), /^sha256:[a-f0-9]{64}$/);
    assert.match(String(manifest.updatedAt), /^\d{4}-\d{2}-\d{2}T/);
    const { database: _database, updatedAt: _updatedAt, schema, ...rest } = manifest;
    assert.deepEqual(rest, {
        actions: ["count", "explode", "spin"],
        artifactHash: null,
        clientBundleHash: sha256(bundle),
        appId: "http",
        domains: [],
        endpoints: [
            { method: "GET", name: "hello", path: "/api/hello", readOnly: true },
            { method: "POST", name: "addNote", path: "/api/notes", readOnly: false },
            { method: "GET", name: "plain", path: "/api/plain", readOnly: true },
            { method: "GET", name: "empty", path: "/api/empty", readOnly: true },
            { method: "GET", name: "raw", path: "/api/raw", readOnly: true },
            { method: "GET", name: "broken", path: "/api/broken", readOnly: true }
        ],
        favicon: null,
        inspectPolicy: "public",
        limits: DEV_APP_LIMITS,
        mutationDetails: [{ guards: [], mode: "source-backed", name: "add" }],
        mutations: ["add"],
        name: "Dev Fixture",
        queries: ["list", "whoami", "greeting", "fail"],
        runtimeVersion: packageManifest.version,
        slug: null,
        tools: {},
        url: server.url
    });
    assert.deepEqual(Object.keys(asRecord(schema)), ["notes"]);
});

test("inspection routes answer GET only", async () => {
    for (const path of ["/__nook/manifest", "/__nook/db", "/__nook/logs", "/__nook/usage"]) {
        const res = await fetch(`${base}${path}`, { method: "POST" });
        assert.equal(res.status, 405, path);
        assert.equal(res.headers.get("allow"), "GET");
        await res.text();
    }
});

test("url, db and tables routes report local state", async () => {
    assert.deepEqual((await getJson("/__nook/url")).body, { basePath: "", url: server.url });
    const tables = asRecord((await getJson("/__nook/db/tables")).body);
    assert.deepEqual(tables.tables, ["notes"]);
    const counts = asRecord(tables.counts);
    assert.equal(typeof counts.notes, "number");
    const dump = asRecord((await getJson("/__nook/db")).body);
    assert.equal(dump.truncated, false);
    const rows = asRecord(dump.tables).notes;
    assert.ok(Array.isArray(rows));
    assert.equal(rows.length, counts.notes);
    for (const row of rows) {
        assert.deepEqual(Object.keys(asRecord(row)).sort(), ["createdAt", "id", "text", "updatedAt"]);
    }
});

test("an unknown /__nook path is a plain 404 that sends nobody to deploy", async () => {
    for (const path of ["/__nook/access/status", "/__nook/report"]) {
        const res = await fetch(`${base}${path}`);
        assert.equal(res.status, 404);
        assert.equal(await res.text(), "Not found");
    }
});

test("database export pages a table under one schema hash", async () => {
    const meta = await getJson("/__nook/db/export");
    assert.equal(meta.headers.get("cache-control"), "private, no-store");
    const metadata = asRecord(meta.body);
    const schemaHash = String(metadata.schemaHash);
    assert.deepEqual(metadata, {
        consistency: "per_page",
        appId: "http",
        nookBackup: 1,
        ordering: { rows: "by_creation_asc", tables: "name_asc" },
        schemaHash,
        tables: ["notes"]
    });
    const hash = encodeURIComponent(schemaHash);
    const page = asRecord((await getJson(`/__nook/db/export?table=notes&schemaHash=${hash}`)).body);
    assert.ok(Array.isArray(page.rows));
    assert.equal(page.cursor, null);

    const changed = await getJson("/__nook/db/export?table=notes&schemaHash=sha256%3Aold");
    assert.equal(changed.status, 409);
    assert.deepEqual(changed.body, { error: "Database schema changed during export." });
    const unknown = await getJson(`/__nook/db/export?table=missing&schemaHash=${hash}`);
    assert.equal(unknown.status, 404);
    assert.deepEqual(unknown.body, { error: "Unknown table: missing" });
    const badCursor = await getJson(`/__nook/db/export?table=notes&schemaHash=${hash}&cursor=garbage`);
    assert.equal(badCursor.status, 400);
    assert.deepEqual(badCursor.body, { error: "Database export cursor is malformed or unauthenticated." });
});

test("usage counts requests and writes the way a server does", async () => {
    const own = await startDevServer({ appDir: writeApp(fixtureFiles()), appId: "usage", port: 0, quiet: true, authBaseUrl: AUTH_BASE_URL });
    const ownBase = `http://127.0.0.1:${own.port}`;
    const counts = async () => {
        const usage = asRecord(await (await fetch(`${ownBase}/__nook/usage`)).json());
        assert.equal(usage.limits, null, "nook dev caps no stored rows or bytes");
        assert.deepEqual(Object.keys(asRecord(usage.state)).sort(), ["stateBytes", "stateRows"]);
        const buckets = usage.usage as { bucket: string; count: number; windowStart: string }[];
        for (const bucket of buckets) assert.match(bucket.windowStart, /T00:00:00\.000Z$/);
        return Object.fromEntries(buckets.map((bucket) => [bucket.bucket, bucket.count]));
    };
    try {
        assert.deepEqual(await counts(), { requests: 1 });
        await (await fetch(`${ownBase}/__nook/auth/session`, { method: "POST", headers: { origin: ownBase } })).text();
        assert.deepEqual(await counts(), { requests: 2 }, "local auth routes are not counted");
        await (await fetch(`${ownBase}/api/hello`)).text();
        assert.deepEqual(await counts(), { requests: 4 }, "a read-only endpoint is not a write");
        await (await fetch(`${ownBase}/api/notes`, { method: "POST", body: `{"text":"x"}` })).text();
        assert.deepEqual(await counts(), { mutations: 1, requests: 6 });
    }
    finally {
        await own.close();
    }
});

test("storage uploads, downloads and lists files per identity", async () => {
    const upload = await fetch(`${base}/storage?nook_guest=alice`, { method: "POST", body: "private bytes", headers: { "content-type": "text/plain" } });
    assert.equal(upload.status, 201);
    const stored = asRecord(await upload.json());
    assert.equal(stored.contentType, "text/plain");
    assert.equal(stored.size, 13);
    assert.match(String(stored.key), /^private\/[a-f0-9]{32}$/);
    assert.equal(stored.url, `${base}/storage/${stored.key}`);

    const download = await fetch(`${base}/storage/${stored.key}?nook_guest=alice`);
    assert.equal(download.status, 200);
    assert.equal(await download.text(), "private bytes");

    const publicUpload = asRecord(await (await fetch(`${base}/storage?nook_guest=alice&public=1`, { method: "POST", body: "public bytes", headers: { "content-type": "text/plain" } })).json());
    assert.match(String(publicUpload.key), /^public\//);
    const unsignedDownload = await fetch(`${base}/storage/${publicUpload.key}`);
    assert.equal(unsignedDownload.status, 200);
    assert.equal(await unsignedDownload.text(), "public bytes");
    assert.equal(unsignedDownload.headers.get("content-disposition"), null);

    const unsignedUpload = await getJson("/storage", { method: "POST", body: "anon", headers: { "content-type": "text/plain" } });
    assert.equal(unsignedUpload.status, 403);
    assert.deepEqual(unsignedUpload.body, { error: { code: "forbidden", message: "A guest session or sign-in is required." } });

    const listing = asRecord((await getJson("/__nook/storage")).body);
    assert.equal(listing.configured, true);
    assert.equal(listing.totalCount, 2);
    assert.equal(listing.totalBytes, 25);
    assert.equal(listing.truncated, false);
    const objects = listing.objects as Record<string, unknown>[];
    assert.deepEqual(objects.map((object) => [object.key, object.uploaderId, object.visibility]).sort(), [
        [publicUpload.key, "guest:alice", "public"],
        [stored.key, "guest:alice", "private"]
    ].sort());

    const svgUpload = asRecord(await (await fetch(`${base}/storage?nook_guest=alice&public=1`, { method: "POST", body: "<svg/>", headers: { "content-type": "image/svg+xml" } })).json());
    const svgDownload = await fetch(`${base}/storage/${svgUpload.key}`);
    assert.equal(svgDownload.headers.get("content-type"), "image/svg+xml");
    assert.equal(svgDownload.headers.get("content-disposition"), "attachment");
    assert.equal(svgDownload.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    await svgDownload.text();
});

test("local auth routes create, reuse and end guest sessions", async () => {
    const getSession = await fetch(`${base}/__nook/auth/session`);
    assert.equal(getSession.status, 405);
    assert.equal(getSession.headers.get("allow"), "POST");
    await getSession.text();

    const crossOrigin = await getJson("/__nook/auth/session", { method: "POST" });
    assert.equal(crossOrigin.status, 403);
    assert.equal(crossOrigin.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(crossOrigin.body, { error: "Auth requests must come from the app's origin." });

    const created = await fetch(`${base}/__nook/auth/session`, { method: "POST", headers: { origin: base } });
    assert.equal(created.status, 200);
    assert.equal(created.headers.get("cache-control"), "private, no-store");
    const cookie = (created.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    assert.match(cookie, /^nook_guest_[a-f0-9]{24}=v1\./);
    const first = asRecord(await created.json());
    assert.equal(first.requireSignIn, false);
    const guest = asRecord(first.auth);
    assert.deepEqual({ ...guest, userId: "" }, { displayName: "Guest", isAuthenticated: false, isGuest: true, isSignedIn: false, provider: "guest", userId: "" });

    const reused = await fetch(`${base}/__nook/auth/session`, { method: "POST", headers: { cookie, origin: base } });
    assert.equal(reused.headers.get("set-cookie"), null);
    assert.deepEqual(await reused.json(), first);

    const socket = await openSocket(`ws://127.0.0.1:${server.port}/__nook/ws`, { headers: { cookie }, origin: base });
    assert.equal(asRecord((await socket.take(op("auth.result"))).auth).userId, guest.userId);
    await socket.close();

    const wrongOrigin = await getJson("/api/hello", { headers: { cookie, origin: "http://evil.test" } });
    assert.equal(wrongOrigin.status, 403);
    assert.deepEqual(wrongOrigin.body, { error: "Guest requests must come from the app's origin." });

    const signOut = await fetch(`${base}/__nook/auth/sign-out`, { method: "POST", headers: { cookie, origin: base } });
    const next = asRecord(await signOut.json());
    assert.equal(next.requireSignIn, false);
    assert.notEqual(asRecord(next.auth).userId, guest.userId);
    assert.match(signOut.headers.get("set-cookie") ?? "", /^nook_guest_[a-f0-9]{24}=v1\./);
    const afterSignOut = await getJson("/api/hello", { headers: { cookie, origin: base } });
    assert.equal(asRecord(afterSignOut.body).user, null, "the ended session no longer identifies the caller");

    const unknown = await getJson("/__nook/auth/elsewhere", { method: "POST", headers: { origin: base } });
    assert.equal(unknown.status, 404);
    assert.deepEqual(unknown.body, { error: "Unknown auth route." });
    const upgrade = await getJson("/__nook/auth/upgrade", { method: "POST", headers: { origin: base } });
    assert.equal(upgrade.status, 401);
    assert.deepEqual(upgrade.body, { error: "Sign in before upgrading a guest session." });
});

test("a signed-in upgrade moves guest rows to the account and runs onGuestUpgrade", async () => {
    const serverSource = `import { app, mutation, query, string, table, userId } from "nook/server";
export default app({
  name: "Upgrade",
  schema: { owned: table({ owner: userId(), text: string() }), upgrades: table({ fromGuest: string(), toUser: string() }) },
  auth: {
    onGuestUpgrade: async (ctx, upgrade) => { await ctx.db.upgrades.insert({ fromGuest: upgrade.guestUserId, toUser: upgrade.userId }); }
  },
  mutations: { addNote: mutation(async (ctx, text: string) => (await ctx.db.owned.insert({ owner: ctx.auth.userId, text })).id) },
  queries: { mine: query(async (ctx) => (await ctx.db.owned.withIndex("by_creation").collect()).filter((row) => row.owner === ctx.auth.userId).map((row) => row.text)) }
});
`;
    const own = await startDevServer({ appDir: writeApp(fixtureFiles({ "server/index.ts": serverSource })), appId: "upgrade", port: 0, quiet: true, authBaseUrl: AUTH_BASE_URL });
    const ownBase = `http://127.0.0.1:${own.port}`;
    const identity = await installIdentityStandIn();
    try {
        const created = await fetch(`${ownBase}/__nook/auth/session`, { method: "POST", headers: { origin: ownBase } });
        const cookie = (created.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
        const guestUserId = String(asRecord(asRecord(await created.json()).auth).userId);
        const guest = await openSocket(`ws://127.0.0.1:${own.port}/__nook/ws`, { headers: { cookie }, origin: ownBase });
        await guest.take(op("auth.result"));
        guest.send({ args: ["guest note"], id: 1, name: "addNote", op: "mutation.run" });
        await guest.take(op("mutation.result", 1));
        await guest.close();

        const token = await identity.token(ownBase);
        const badBody = await fetch(`${ownBase}/__nook/auth/upgrade`, { method: "POST", body: "[]", headers: { cookie, origin: ownBase, "x-nook-token": token } });
        assert.equal(badBody.status, 400);
        assert.deepEqual(await badBody.json(), { error: "Guest upgrades require a JSON guestUserId value." });
        const nothing = await fetch(`${ownBase}/__nook/auth/upgrade`, { method: "POST", body: `{"guestUserId":null}`, headers: { cookie, origin: ownBase, "x-nook-token": token } });
        assert.equal(asRecord(await nothing.json()).upgraded, false);
        const devGuest = await fetch(`${ownBase}/__nook/auth/upgrade?nook_guest=alice`, { method: "POST", body: JSON.stringify({ guestUserId }), headers: { cookie, origin: ownBase, "x-nook-token": token } });
        assert.equal(devGuest.status, 409);
        assert.deepEqual(await devGuest.json(), { error: "Development guest identities cannot be upgraded. Reset the development guest first." });

        const upgraded = await fetch(`${ownBase}/__nook/auth/upgrade`, { method: "POST", body: JSON.stringify({ guestUserId }), headers: { cookie, origin: ownBase, "x-nook-token": token } });
        assert.equal(upgraded.status, 200);
        const result = asRecord(await upgraded.json());
        assert.equal(result.upgraded, true);
        assert.equal(asRecord(result.auth).userId, "local:usr_devtestsubject0001");

        const tables = asRecord(asRecord(await (await fetch(`${ownBase}/__nook/db`)).json()).tables);
        assert.deepEqual((tables.owned as Record<string, unknown>[]).map((row) => [row.owner, row.text]), [["local:usr_devtestsubject0001", "guest note"]]);
        assert.deepEqual((tables.upgrades as Record<string, unknown>[]).map((row) => [row.fromGuest, row.toUser]), [[guestUserId, "local:usr_devtestsubject0001"]]);

        const replay = await fetch(`${ownBase}/__nook/auth/upgrade`, { method: "POST", body: JSON.stringify({ guestUserId }), headers: { cookie, origin: ownBase, "x-nook-token": token } });
        assert.equal(asRecord(await replay.json()).upgraded, false, "a repeated upgrade to the same account is a no-op");
    }
    finally {
        identity.restore();
        await own.close();
    }
});

test("requireSignIn turns guests away everywhere", async () => {
    const serverSource = `import { app, endpoint, query } from "nook/server";
export default app({
  name: "Members",
  auth: { requireSignIn: true },
  queries: { ping: query(async () => "pong") },
  endpoints: { ping: endpoint({ method: "GET", path: "/api/ping" }, async () => "pong") }
});
`;
    const own = await startDevServer({ appDir: writeApp(fixtureFiles({ "server/index.ts": serverSource })), appId: "members", port: 0, quiet: true, authBaseUrl: AUTH_BASE_URL });
    const ownBase = `http://127.0.0.1:${own.port}`;
    try {
        const page = await (await fetch(`${ownBase}/`)).text();
        assert.match(page, /window\.__NOOK_AUTH__ = \{"allowGuestOverride":true,"authBaseUrl":"https:\/\/auth\.nook\.test","requireSignIn":true,"session":\{"auth":null\}\};/);
        const session = await fetch(`${ownBase}/__nook/auth/session`, { method: "POST", headers: { origin: ownBase } });
        assert.deepEqual(await session.json(), { auth: null, requireSignIn: true });
        assert.equal(session.headers.get("set-cookie"), null);
        const endpoint = await fetch(`${ownBase}/api/ping?nook_guest=alice`);
        assert.equal(endpoint.status, 401);
        assert.deepEqual(await endpoint.json(), { error: "Sign in is required." });
        await assert.rejects(openSocket(`ws://127.0.0.1:${own.port}/__nook/ws?nook_guest=alice`), /Unexpected server response: 401/);
    }
    finally {
        await own.close();
    }
});

test("an app favicon is served with its security headers", async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>`;
    const own = await startDevServer({ appDir: writeApp(fixtureFiles({ "favicon.svg": svg })), appId: "favicon", port: 0, quiet: true, authBaseUrl: AUTH_BASE_URL });
    const ownBase = `http://127.0.0.1:${own.port}`;
    try {
        const hash = sha256(svg);
        const res = await fetch(`${ownBase}/favicon.svg`);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("content-type"), "image/svg+xml");
        assert.equal(res.headers.get("cache-control"), "no-store");
        assert.equal(res.headers.get("etag"), JSON.stringify(hash));
        assert.equal(res.headers.get("content-security-policy"), "default-src 'none'; style-src 'unsafe-inline'; sandbox");
        assert.equal(res.headers.get("x-content-type-options"), "nosniff");
        assert.equal(await res.text(), svg);
        const head = await fetch(`${ownBase}/favicon.svg`, { method: "HEAD" });
        assert.equal(head.status, 200);
        assert.equal(await head.text(), "");
        const page = await (await fetch(`${ownBase}/`)).text();
        assert.ok(page.includes(`    <link rel="icon" type="image/svg+xml" href="/favicon.svg?v=${encodeURIComponent(hash)}" />\n    <title>Dev Fixture</title>`));
        const manifest = asRecord(await (await fetch(`${ownBase}/__nook/manifest`)).json());
        assert.deepEqual(manifest.favicon, { bytes: Buffer.byteLength(svg), contentType: "image/svg+xml", hash, routePath: "/favicon.svg", sourcePath: "favicon.svg" });
    }
    finally {
        await own.close();
    }
});

test("html escapes the title and keeps script JSON inert", () => {
    const page = html(`A <b>"&'</b>`, { authBaseUrl: "https://auth.test/</script>", clientBundleHash: "sha256:x y" });
    assert.ok(page.includes("<title>A &lt;b&gt;&quot;&amp;&#39;&lt;/b&gt;</title>"));
    assert.ok(page.includes(`{"allowGuestOverride":true,"authBaseUrl":"https://auth.test/\\u003c/script>","requireSignIn":false}`));
    assert.ok(page.includes(`src="/client.js?v=sha256%3Ax%20y"`));
    assert.ok(html("T").includes(`<script type="module" src="/client.js"></script>`));
    assert.ok(html("T").includes(`window.__NOOK_AUTH__ = {"allowGuestOverride":true,"requireSignIn":false};`));
});

test("shell path rules keep Nook routes out of the client shell", () => {
    const request = (method: string, accept?: string) => ({ headers: accept === undefined ? {} : { accept }, method }) as IncomingMessage;
    for (const path of ["/client.js", "/favicon.ico", "/favicon.svg", "/__nook", "/__nook/ws", "/__span", "/__span/x", "/auth/login"]) {
        assert.equal(dev.isReservedClientShellPath(path), true, path);
    }
    assert.equal(dev.isReservedClientShellPath("/auth/callback"), false);
    assert.equal(dev.isClientShellRequest(request("GET", "text/html"), "/a/b"), true);
    assert.equal(dev.isClientShellRequest(request("POST", "text/html"), "/a/b"), false);
    assert.equal(dev.isClientShellRequest(request("GET", "application/json"), "/a/b"), false);
    assert.equal(dev.wantsHtml(request("GET")), true);
});

test("HTTP adapters shape endpoint requests and responses", async () => {
    await assert.rejects(adapters.readRequestBody(Readable.from([Buffer.alloc(3), Buffer.alloc(3)]) as unknown as IncomingMessage, 5), { message: "Request body exceeds 5 bytes." });
    assert.deepEqual(await adapters.readRequestBody(Readable.from([Buffer.from("ab"), Buffer.from("c")]) as unknown as IncomingMessage), Buffer.from("abc"));
    assert.deepEqual(adapters.headersFromNodeRequest({ Accept: "a", "set-cookie": ["x=1", "y=2"], skipped: undefined }), { accept: "a", "set-cookie": "x=1, y=2" });

    const request = adapters.createEndpointRequest({ body: Buffer.from(`{"a":1}`), headers: { "X-Thing": "v" }, method: "post", url: new URL("http://h/p/q?x=1") });
    assert.equal(request.method, "POST");
    assert.equal(request.path, "/p/q");
    assert.equal(request.url, "http://h/p/q?x=1");
    assert.equal(request.query.get("x"), "1");
    assert.equal(request.headers.get("x-THING"), "v");
    assert.equal(request.headers.has("missing"), false);
    assert.deepEqual(await request.json(), { a: 1 });
    assert.equal(await request.text(), `{"a":1}`);
    assert.deepEqual([...await request.bytes()], [...Buffer.from(`{"a":1}`)]);

    assert.equal(adapters.endpointStatus(404), 404);
    assert.equal(adapters.endpointStatus("201"), 201);
    assert.equal(adapters.endpointStatus(99), 200);
    assert.equal(adapters.endpointStatus(1.5, 500), 500);
    assert.deepEqual(adapters.headersToObject(new Headers({ A: "1" })), { a: "1" });
    // An array has entries() too, so it takes the iterable branch: index keys, joined pairs.
    assert.deepEqual(adapters.headersToObject([["k", 2]]), { 0: "k,2" });
    assert.deepEqual(adapters.headersToObject({ k: true }), { k: "true" });
    assert.deepEqual(adapters.headersToObject(null), {});

    assert.deepEqual(await adapters.normalizeEndpointResponse(undefined), { body: Buffer.alloc(0), headers: {}, status: 204 });
    assert.deepEqual(await adapters.normalizeEndpointResponse("hi"), { body: Buffer.from("hi"), headers: { "Content-Type": "text/plain; charset=utf-8" }, status: 200 });
    assert.deepEqual(await adapters.normalizeEndpointResponse({ a: 1 }), { body: Buffer.from(`{"a":1}`), headers: { "Content-Type": "application/json; charset=utf-8" }, status: 200 });
    assert.deepEqual(await adapters.normalizeEndpointResponse({ body: new Uint8Array([1, 2]), headers: { X: "y" }, kind: "response", status: 418 }), { body: Buffer.from([1, 2]), headers: { X: "y" }, status: 418 });

    assert.deepEqual(adapters.sanitizeEndpointResponseHeaders({
        Connection: "close",
        "Content-Length": "9",
        "Set-Cookie": "__Host-nook_guest_ff=1",
        "X-Ok": 1,
        "bad header": "x"
    }), { "x-ok": "1" });

    const app = { endpoints: { a: { handler: () => null, method: "post", path: "/a" }, b: { handler: () => null, method: "GET", path: "/b", readOnly: true } } };
    assert.deepEqual(adapters.endpointDefinitions(app).map(({ handler: _handler, ...rest }) => rest), [
        { method: "POST", name: "a", path: "/a", readOnly: false },
        { method: "GET", name: "b", path: "/b", readOnly: true }
    ]);
    assert.equal(adapters.findEndpoint(app, "post", "/a")?.name, "a");
    assert.equal(adapters.findEndpoint(app, undefined, "/b")?.name, "b");
    assert.equal(adapters.findEndpoint(app, "GET", "/a"), null);
});
