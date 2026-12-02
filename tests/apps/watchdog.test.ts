// A handler stuck in a synchronous loop blocks the whole server. The watchdog thread notices, names the app and the
// handler on standard error, and ends the process; a restart serves every other app. Slow work that does not block
// the main thread, a five second action or a large export, does not trip it.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, test } from "node:test";
import { API, Browser, adminToken, deploy, makeApp, makeTempDir, mutate, nook, notesServer, send, startServer, subscribe, type Running } from "./helpers.ts";

const WATCHDOG_MS = 3000;

function loopServer(): string {
    return `import { app, mutation, query, string, table } from "nook/server";

export default app({
  name: "Looper",
  schema: { items: table({ text: string() }), marks: table({ text: string() }) },
  queries: {
    list: query(async (ctx) => (await ctx.db.marks.withIndex("by_creation").collect()).map((mark) => mark.text))
  },
  mutations: {
    bulk: mutation(async (ctx, count: number) => {
      const text = "x".repeat(2000);
      for (let i = 0; i < count; i += 1) {
        await ctx.db.items.insert({ text });
      }
      return count;
    }),
    spin: mutation(async (ctx) => {
      await ctx.db.marks.insert({ text: "before the loop" });
      for (let i = 0; i < Infinity; i += 1) {}
    })
  }
});
`;
}

const started: Running[] = [];
after(async () => {
    await Promise.all(started.map((server) => server.kill("SIGKILL")));
});

async function start(dataDir: string): Promise<Running> {
    const server = await startServer(dataDir, { env: { NOOK_WATCHDOG_MS: String(WATCHDOG_MS) } });
    started.push(server);
    return server;
}

test("a handler stuck in a loop ends the server with the app and handler named, and a restart serves the other apps", { timeout: 180_000 }, async () => {
    const dataDir = join(makeTempDir("watchdog-"), "data");
    let server = await start(dataDir);
    const token = await adminToken(dataDir, server.port);
    const notes = await deploy(makeApp(notesServer()), { port: server.port, token });
    const looper = await deploy(makeApp(loopServer()), { port: server.port, token });

    // Slow work that runs off the main thread or in pages: longer than the watchdog limit in total, and it survives.
    const writer = await new Browser(server.port, notes.url).connect();
    for (let n = 0; n < 6; n += 1) {
        const rows = await mutate(writer, 10 + n, "add", `note ${n} ${"x".repeat(2000)}`);
        assert.equal(rows.op, "mutation.result");
    }
    writer.send({ id: 1, op: "action.run", name: "slow", args: [4500] });
    const slow = await writer.take((frame) => frame.id === 1 && frame.op !== undefined && frame.op !== "query.result", 30_000);
    assert.equal(slow.op, "action.result", JSON.stringify(slow));
    await writer.close();

    // An export of 4,000 rows of 2 KB, page after page of 1,000 rows, for longer than the watchdog limit.
    const filler = await new Browser(server.port, looper.url).connect();
    for (let n = 0; n < 4; n += 1) {
        assert.equal((await mutate(filler, 100 + n, "bulk", 1000)).op, "mutation.result");
    }
    await filler.close();
    const host = new URL(looper.url).host;
    const auth = { authorization: `Bearer ${token}` };
    const meta = JSON.parse((await send(server.port, host, "/__nook/db/export", { headers: auth })).text) as { schemaHash: string };
    let exported = 0;
    const exportStarted = Date.now();
    while (Date.now() - exportStarted < WATCHDOG_MS + 1000) {
        let cursor: string | null = null;
        do {
            const page = await send(server.port, host, `/__nook/db/export?table=items&limit=1000&schemaHash=${encodeURIComponent(meta.schemaHash)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { headers: auth });
            assert.equal(page.status, 200, page.text);
            const body = JSON.parse(page.text) as { cursor: string | null; rows: unknown[] };
            exported += body.rows.length;
            cursor = body.cursor;
        } while (cursor);
    }
    assert.ok(exported >= 8000, `exported ${exported} rows`);
    assert.equal(await Promise.race([server.exited.then(() => "exited"), new Promise((resolve) => setTimeout(() => resolve("running"), 500))]), "running");

    const stuck = await new Browser(server.port, looper.url).connect();
    const pressed = Date.now();
    stuck.send({ id: 1, op: "mutation.run", name: "spin", args: [] });
    const exit = await server.exited;
    const elapsed = Date.now() - pressed;
    assert.equal(exit.code, 70, `exit ${JSON.stringify(exit)}\n${server.stderr()}`);
    assert.ok(elapsed < WATCHDOG_MS + 4000, `ended ${elapsed} ms after the loop started`);
    const report = server.stderr().split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as Record<string, unknown>).find((line) => String(line.msg).startsWith("watchdog:"));
    assert.ok(report, server.stderr());
    assert.equal(report.app, "looper");
    assert.equal(report.appId, looper.appId);
    assert.equal(report.handler, "mutation spin");
    assert.ok((report.stalledMs as number) >= WATCHDOG_MS);

    server = await start(dataDir);
    const reader = await new Browser(server.port, notes.url).connect();
    assert.equal((await subscribe(reader, 1, "list") as string[]).length, 6);
    await reader.close();
    const looperReader = await new Browser(server.port, looper.url).connect();
    assert.deepEqual(await subscribe(looperReader, 1, "list"), [], "the stuck mutation never committed");
    await looperReader.close();
    const logs = await nook(["logs", looper.appId, "--api", API], { port: server.port, token });
    assert.equal(logs.code, 0, logs.stderr);
    const reason = (JSON.parse(logs.stdout) as { level: string; message: string }[]).find((entry) => entry.level === "error");
    assert.match(reason?.message ?? logs.stdout, /restarted because mutation spin ran for \d+ s without returning/);
    await server.kill();
});
