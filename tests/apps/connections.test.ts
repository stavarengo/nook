// Open WebSockets are capped per client address and for the whole server, and open queries per connection.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { WebSocket } from "ws";
import { Browser, adminToken, deploy, makeApp, makeTempDir, op, startServer, type Deployed, type Running } from "./helpers.ts";

const dataDir = join(makeTempDir("connections-"), "data");
let server: Running;
let app: Deployed;
let cookie: string;

const searchServer = `import { app, query, string, table } from "nook/server";

export default app({
  name: "Search",
  schema: { notes: table({ text: string() }) },
  queries: {
    find: query(async (ctx, text: string) => (await ctx.db.notes.withIndex("by_creation").collect()).filter((note) => note.text === text).length)
  }
});
`;

before(async () => {
    server = await startServer(dataDir, { env: { NOOK_TRUSTED_PROXY: "true", NOOK_LIMIT_CONNECTIONS_PER_ADDRESS: "3", NOOK_LIMIT_CONNECTIONS: "5", NOOK_LIMIT_SUBSCRIPTIONS_PER_CONNECTION: "4" } });
    app = await deploy(makeApp(searchServer), { port: server.port, token: await adminToken(dataDir, server.port) });
    const browser = new Browser(server.port, app.url);
    await browser.open();
    cookie = browser.cookie;
});

after(async () => {
    await server?.kill();
});

type Opened = { ws: WebSocket; frames: Record<string, unknown>[] };

/** A WebSocket to the app from `address`, as the proxy in front reports it; the HTTP status when the server refuses it. */
function connectFrom(address: string): Promise<Opened | number> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${server.port}/__nook/ws`, { headers: { host: new URL(app.url).host, origin: app.url, cookie, "x-forwarded-for": address } });
        const frames: Record<string, unknown>[] = [];
        ws.on("message", (raw) => frames.push(JSON.parse(String(raw)) as Record<string, unknown>));
        ws.once("open", () => resolve({ ws, frames }));
        ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
        ws.once("error", reject);
    });
}

async function frame(opened: Opened, match: (frame: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
    for (let waited = 0; waited < 10_000; waited += 20) {
        const found = opened.frames.find(match);
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`No matching frame. Received: ${JSON.stringify(opened.frames)}`);
}

const close = (opened: Opened) => new Promise<void>((resolve) => {
    opened.ws.once("close", () => resolve());
    opened.ws.close();
});

test("one address may hold NOOK_LIMIT_CONNECTIONS_PER_ADDRESS sockets and the server NOOK_LIMIT_CONNECTIONS, and a closed one frees its place", { timeout: 60_000 }, async () => {
    const first: Opened[] = [];
    for (let n = 0; n < 3; n += 1) {
        const opened = await connectFrom("203.0.113.1");
        assert.notEqual(typeof opened, "number", `socket ${n + 1} from one address`);
        first.push(opened as Opened);
    }
    assert.equal(await connectFrom("203.0.113.1"), 429, "a fourth from the same address");
    const second = [await connectFrom("203.0.113.2"), await connectFrom("203.0.113.2")] as Opened[];
    assert.ok(second.every((opened) => typeof opened !== "number"));
    assert.equal(await connectFrom("203.0.113.3"), 429, "a sixth on the server");
    await close(first[0]);
    const freed = await connectFrom("203.0.113.3");
    assert.notEqual(typeof freed, "number", "a closed socket frees its place");
    await Promise.all([...first.slice(1), ...second, freed as Opened].map(close));
});

test("one connection may hold NOOK_LIMIT_SUBSCRIPTIONS_PER_CONNECTION queries; subscribing again to an open one and unsubscribing still work", { timeout: 60_000 }, async () => {
    const opened = await connectFrom("198.51.100.1") as Opened;
    await frame(opened, op("auth.result"));
    const subscribe = (id: number, text: string) => opened.ws.send(JSON.stringify({ id, op: "query.subscribe", name: "find", args: [text] }));
    for (let n = 1; n <= 4; n += 1) {
        subscribe(n, `text ${n}`);
        assert.equal((await frame(opened, (candidate) => candidate.id === n)).op, "query.result");
    }
    subscribe(5, "text 5");
    const refused = await frame(opened, (candidate) => candidate.id === 5);
    assert.equal(refused.op, "error");
    assert.match(String(refused.error), /already has 4 queries open/);
    subscribe(6, "text 4");
    assert.equal((await frame(opened, (candidate) => candidate.id === 6)).op, "query.result", "the same query again is not a new one");
    const subscriptionId = (opened.frames.find((candidate) => candidate.id === 1) as { subscriptionId: string }).subscriptionId;
    opened.ws.send(JSON.stringify({ id: 7, op: "query.unsubscribe", subscriptionId }));
    await frame(opened, (candidate) => candidate.id === 7);
    subscribe(8, "text 5");
    assert.equal((await frame(opened, (candidate) => candidate.id === 8)).op, "query.result", "an unsubscribe frees a place");
    await close(opened);
});
