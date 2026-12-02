import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import { number, string, table } from "../../dist/database/index.js";
import { LogBuffer, StateCell } from "../../dist/runtime.js";
import { rejectsWith } from "./fixtures.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const twoTables = () => ({ b: table({ x: string() }), a: table({ n: number() }) });

describe("StateCell manifest", () => {
    test("hashes the canonical JSON of the serialized schema", () => {
        const empty = new StateCell(undefined).manifest();
        assert.deepEqual(empty, {
            apiVersion: 1,
            indexCodecVersion: 1,
            schema: {},
            schemaHash: "sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"
        });
        const canonical = '{"t":{"fields":{"a":{"kind":"string"}},"indexes":[],"kind":"table"}}';
        const expected = `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
        assert.equal(new StateCell({ t: table({ a: string() }) }).manifest().schemaHash, expected);
    });

    test("ignores field order but not field content", () => {
        const left = new StateCell({ t: table({ a: string(), b: number() }) }).manifest().schemaHash;
        const right = new StateCell({ t: table({ b: number(), a: string() }) }).manifest().schemaHash;
        const other = new StateCell({ t: table({ a: string(), b: string() }) }).manifest().schemaHash;
        assert.equal(left, right);
        assert.notEqual(left, other);
    });

    test("activates the schema on construction under app id local", async () => {
        const cell = new StateCell(twoTables());
        await cell.activation;
        assert.equal(cell.appId, "local");
        const report = (await cell.store.inspect("local")) as { schemaHash: string };
        assert.equal(report.schemaHash, cell.manifest().schemaHash);
        assert.deepEqual(cell.listTables(), ["a", "b"]);
    });

    test("uses a random cursor secret unless one is given", () => {
        const first = new StateCell(undefined).cursorSecret;
        assert.match(first, /^[A-Za-z0-9_-]{43}$/);
        assert.notEqual(first, new StateCell(undefined).cursorSecret);
        assert.equal(new StateCell(undefined, { cursorSecret: "fixed", appId: "dep" }).cursorSecret, "fixed");
    });

    test("throws at construction for an invalid schema", () => {
        assert.throws(() => new StateCell({ "bad-name": table({}) }), {
            message: `Table name "bad-name" must start with a letter and contain only letters, numbers, and underscores.`
        });
    });
});

describe("StateCell operations", () => {
    test("a read does not wait for a running write and sees the state before it", async () => {
        const cell = new StateCell(twoTables());
        await cell.activation;
        const order: string[] = [];
        const write = cell.transaction(async (db) => {
            await sleep(30);
            await db.a.insert({ n: 1 });
            order.push("write");
        });
        const read = cell.read(async (db) => {
            order.push("read");
            return db.a.withIndex("by_creation").count();
        });
        assert.equal(await read, 0);
        await write;
        assert.deepEqual(order, ["read", "write"]);
        assert.equal(await cell.read((db) => db.a.withIndex("by_creation").count()), 1);
    });

    test("a schema swap waits for running reads and holds new reads until it lands", async () => {
        const cell = new StateCell(twoTables());
        await cell.activation;
        const order: string[] = [];
        let finishRead!: () => void;
        const longRead = cell.read(async () => {
            await new Promise<void>((resolve) => {
                finishRead = resolve;
            });
            order.push("long read");
        });
        await sleep(5);
        const swap = cell.updateSchema({ c: table({ y: string() }) }, () => order.push("swap"));
        await sleep(5);
        const lateRead = cell.read(() => {
            order.push("late read");
            return cell.listTables();
        });
        await sleep(20);
        assert.deepEqual(order, []);
        finishRead();
        await swap;
        assert.deepEqual(await lateRead, ["c"]);
        await longRead;
        assert.deepEqual(order, ["long read", "swap", "late read"]);
    });

    test("updateSchema passes confirmed table deletions to the store", async () => {
        const cell = new StateCell(twoTables());
        await cell.transaction(async (db) => {
            await db.a.insert({ n: 1 });
        });
        await assert.rejects(cell.updateSchema({ b: table({ x: string() }) }), { name: "DestructiveSchemaChangeError", tables: [{ table: "a", rowCount: 1 }] });
        assert.deepEqual(cell.listTables(), ["a", "b"]);
        await cell.updateSchema({ b: table({ x: string() }) }, undefined, [{ table: "a", rowCount: 1 }]);
        assert.deepEqual(cell.listTables(), ["b"]);
    });

    test("transaction limits from the cell reach every write", async () => {
        const cell = new StateCell(twoTables(), { transactionLimits: { stateRowsLimit: 1 } });
        await cell.transaction((db) => db.a.insert({ n: 1 }));
        await rejectsWith(cell.transaction((db) => db.a.insert({ n: 2 })), "State row limit exceeded (1).");
    });

    test("a failing operation does not block the next one", async () => {
        const cell = new StateCell(twoTables());
        const failing = cell.transaction(async () => {
            throw new Error("boom");
        });
        const after = cell.read(() => "still running");
        await rejectsWith(failing, "boom");
        assert.equal(await after, "still running");
    });

    test("transaction returns the result and changed tables, readTracked the read tables", async () => {
        const cell = new StateCell(twoTables());
        const written = await cell.transaction(async (db) => {
            await db.b.insert({ x: "1" });
            await db.a.insert({ n: 1 });
            return "ok";
        });
        assert.deepEqual(written, { result: "ok", changedTables: ["a", "b"] });
        const tracked = await cell.readTracked(async (db) => {
            await db.b.withIndex("by_creation").first();
            return db.a.withIndex("by_creation").count();
        });
        assert.deepEqual(tracked, { readTables: ["a", "b"], result: 1 });
    });

    test("updateSchema swaps the schema and runs onActivated inside the same step", async () => {
        const cell = new StateCell(twoTables());
        let tablesDuringCallback: string[] = [];
        await cell.updateSchema({ c: table({ y: string() }) }, () => {
            tablesDuringCallback = cell.listTables();
        });
        assert.deepEqual(tablesDuringCallback, ["c"]);
        assert.deepEqual(cell.listTables(), ["c"]);
        const { result } = await cell.transaction((db) => db.c.insert({ y: "v" }));
        assert.equal(result.y, "v");
    });

    test("inspectTables reports sorted tables, row counts and the database summary", async () => {
        const cell = new StateCell(twoTables());
        await cell.transaction(async (db) => {
            await db.a.insert({ n: 1 });
            await db.a.insert({ n: 2 });
        });
        const report = await cell.inspectTables();
        assert.deepEqual(report.tables, ["a", "b"]);
        assert.deepEqual(report.counts, { a: 2, b: 0 });
        assert.equal((report.database as { schemaHash: string }).schemaHash, cell.manifest().schemaHash);
    });

    test("dump caps rows across tables and says when it left rows out", async () => {
        const cell = new StateCell(twoTables());
        await cell.transaction(async (db) => {
            for (const n of [1, 2, 3]) {
                await db.a.insert({ n });
            }
            await db.b.insert({ x: "1" });
            await db.b.insert({ x: "2" });
        });
        const full = await cell.dump();
        assert.deepEqual([full.tables.a.length, full.tables.b.length, full.truncated], [3, 2, false]);
        const capped = await cell.dump(4);
        assert.deepEqual([capped.tables.a.length, capped.tables.b.length, capped.truncated], [3, 1, true]);
        const none = await cell.dump(0);
        assert.deepEqual([none.tables.a.length, none.tables.b.length, none.truncated], [0, 0, true]);
        const exact = await cell.dump(5);
        assert.equal(exact.truncated, false);
        assert.ok(full.database);
    });
});

describe("LogBuffer", () => {
    test("keeps the newest entries up to the cap", (t) => {
        t.mock.method(console, "log", () => undefined);
        const buffer = new LogBuffer({ maxEntries: 2 });
        buffer.append("info", "one");
        buffer.append("info", "two", { n: 2 });
        buffer.append("info", "three");
        assert.deepEqual(buffer.entries.map((entry) => entry.message), ["two", "three"]);
        assert.deepEqual(buffer.entries[0].data, { n: 2 });
        assert.ok(!Number.isNaN(Date.parse(buffer.entries[0].at)));
    });

    test("falls back to the default cap of 1000 for a bad cap and floors fractions", () => {
        assert.equal(new LogBuffer().maxEntries, 1000);
        assert.equal(new LogBuffer({ maxEntries: Number.NaN }).maxEntries, 1000);
        assert.equal(new LogBuffer({ maxEntries: Number.POSITIVE_INFINITY }).maxEntries, 1000);
        assert.equal(new LogBuffer({ maxEntries: -1 }).maxEntries, 1000);
        assert.equal(new LogBuffer({ maxEntries: 2.7 }).maxEntries, 2);
        assert.equal(new LogBuffer({ maxEntries: 0 }).maxEntries, 0);
    });

    test("writes each level to its console method after beforeConsoleWrite", (t) => {
        const calls: string[] = [];
        t.mock.method(console, "log", (...args: unknown[]) => calls.push(`log ${args.map(String).join("|")}`));
        t.mock.method(console, "warn", (...args: unknown[]) => calls.push(`warn ${args.map(String).join("|")}`));
        t.mock.method(console, "error", (...args: unknown[]) => calls.push(`error ${args.map(String).join("|")}`));
        const logger = new LogBuffer({ beforeConsoleWrite: () => calls.push("before") }).createLogger();
        logger.info("hello");
        logger.warn("careful", 7);
        logger.error("broken", null);
        assert.deepEqual(calls, [
            "before", "log [nook:info] hello|",
            "before", "warn [nook:warn] careful|7",
            "before", "error [nook:error] broken|"
        ]);
    });
});
