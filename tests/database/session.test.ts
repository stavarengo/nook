import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { DatabaseSession, DEFAULT_DATABASE_LIMITS, MemoryAppStore, string, table } from "../../dist/database/index.js";
import type { DatabaseMetrics, DatabaseOperation, Row } from "../../dist/database/index.js";
import { StateCell } from "../../dist/runtime.js";
import { manifestOf, priorities, rejectsWith, tasksSchema } from "./fixtures.ts";

type Inspection = { metrics: DatabaseMetrics[] };
const lastMetric = async (cell: StateCell): Promise<DatabaseMetrics | undefined> =>
    ((await cell.store.inspect("local")) as Inspection).metrics.at(-1);
const countTasks = (cell: StateCell): Promise<number> => cell.read((db) => db.tasks.withIndex("by_creation").count());

async function seeded(limits: ConstructorParameters<typeof StateCell>[1] = {}, count = 3): Promise<StateCell> {
    const cell = new StateCell(tasksSchema(), limits);
    const writeLimits = cell.limits;
    cell.limits = {};
    await cell.transaction(async (db) => {
        for (let priority = 1; priority <= count; priority += 1) {
            await db.tasks.insert({ title: `t${priority}`, priority });
        }
    });
    cell.limits = writeLimits;
    return cell;
}

describe("defaults", () => {
    test("DEFAULT_DATABASE_LIMITS", () => {
        assert.deepEqual(DEFAULT_DATABASE_LIMITS, {
            maxBytesRead: 4 * 1024 * 1024,
            maxDirectGets: 1000,
            maxIndexKeyBytes: 2048,
            maxRowsRead: 5000,
            maxRowsReturned: 1000,
            maxScanCalls: 100,
            maxValueBytes: 65536,
            maxWrites: 1000
        });
    });
});

describe("read and write capabilities", () => {
    test("query handlers cannot write", async () => {
        const cell = await seeded();
        const [row] = await cell.read((db) => db.tasks.withIndex("by_priority").take(1));
        const writes: DatabaseOperation[] = [
            { kind: "insert", table: "tasks", value: { title: "x", priority: 9 } },
            { id: row.id, kind: "update", patch: { title: "y" }, table: "tasks" },
            { id: row.id, kind: "delete", table: "tasks" }
        ];
        for (const operation of writes) {
            await rejectsWith(cell.read((_db, executor) => executor.execute(operation)), "Query handlers have a read-only database capability.");
        }
        assert.equal(await countTasks(cell), 3);
        assert.equal(await cell.read((db) => "insert" in db.tasks), false, "read tables expose no write methods");
    });

    test("write handlers can read, insert, update and delete", async () => {
        const cell = new StateCell(tasksSchema());
        const { changedTables, result } = await cell.transaction(async (db) => {
            const inserted = await db.tasks.insert({ title: "a", priority: 1, owner: null });
            const updated = await db.tasks.update(inserted.id, { title: "b" });
            const fetched = await db.tasks.get(inserted.id);
            const deletedOnce = await db.tasks.delete(inserted.id);
            const deletedTwice = await db.tasks.delete(inserted.id);
            const kept = await db.tasks.insert({ title: "c", priority: 2 });
            return { deletedOnce, deletedTwice, fetched, inserted, kept, updated };
        });
        assert.deepEqual(changedTables, ["tasks"]);
        assert.equal(result.inserted.title, "a");
        assert.equal(result.inserted.done, false, "defaults are stored on insert");
        assert.equal(Object.hasOwn(result.inserted, "owner"), false, "null clears an optional field");
        assert.match(result.inserted.id, /^[0-9a-f-]{36}$/);
        assert.equal(result.inserted.createdAt, result.inserted.updatedAt);
        assert.ok(!Number.isNaN(Date.parse(result.inserted.createdAt)));
        assert.equal(result.updated?.title, "b");
        assert.equal(result.updated?.id, result.inserted.id);
        assert.equal(result.updated?.createdAt, result.inserted.createdAt);
        assert.equal(result.fetched?.title, "b");
        assert.equal(result.deletedOnce, true);
        assert.equal(result.deletedTwice, false);
        assert.deepEqual(priorities(await cell.read((db) => db.tasks.withIndex("by_priority").collect())), [2]);
    });

    test("get and update return null for a missing row", async () => {
        const cell = new StateCell(tasksSchema());
        assert.equal(await cell.read((db) => db.tasks.get("missing")), null);
        const { result, changedTables } = await cell.transaction((db) => db.tasks.update("missing", { title: "x" }));
        assert.equal(result, null);
        assert.deepEqual(changedTables, []);
    });

    test("reads report the tables they touched", async () => {
        const cell = await seeded();
        const tracked = await cell.readTracked((db) => db.tasks.withIndex("by_priority").first());
        assert.deepEqual(tracked.readTables, ["tasks"]);
        assert.deepEqual((await cell.readTracked(() => 1)).readTables, []);
    });

    test("returned rows are copies", async () => {
        const cell = await seeded();
        const [row] = await cell.read((db) => db.tasks.withIndex("by_priority").take(1));
        row.title = "changed";
        assert.equal((await cell.read((db) => db.tasks.get(row.id)))?.title, "t1");
    });
});

describe("operation validation", () => {
    let cell: StateCell;
    beforeEach(async () => {
        cell = await seeded();
    });

    test("rejects unknown tables, operations and non-string ids", async () => {
        await rejectsWith(cell.read((_db, executor) => executor.execute({ id: "x", kind: "get", table: "nope" })), "Unknown table: nope");
        await rejectsWith(cell.read((_db, executor) => executor.execute({ kind: "drop" } as unknown as DatabaseOperation)), "Unsupported database operation: drop");
        await rejectsWith(cell.read((db) => db.tasks.get(42 as unknown as string)), "Database get id must be a string.");
        await rejectsWith(cell.transaction((db) => db.tasks.update({ id: "x" } as unknown as string, {})), "Database update id must be a string.");
        await rejectsWith(cell.transaction((db) => db.tasks.delete(1 as unknown as string)), "Database delete id must be a string.");
    });

    test("validates inserts", async () => {
        const cases: Array<[Record<string, unknown>, string]> = [
            [{ title: "x", priority: 1, bogus: 1 }, "Unknown field for tasks: bogus"],
            [{ title: "x", priority: 1, id: "mine" }, "Nook manages tasks.id; app code cannot set it directly."],
            [{ title: "x", priority: 1, createdAt: "now" }, "Nook manages tasks.createdAt; app code cannot set it directly."],
            [{ priority: 1 }, "Missing value for tasks.title"],
            [{ title: "x" }, "Missing value for tasks.priority"],
            [{ title: "x", priority: "1" }, "Expected tasks.priority to be a number."],
            [{ title: "x", priority: 1, done: "yes" }, "Expected tasks.done to be a boolean."],
            [{ title: null, priority: 1 }, "Expected tasks.title to be a string."],
            [{ title: "x", priority: 1, owner: "" }, "Expected tasks.owner to be a non-empty user ID."],
            [{ title: "a\u0000", priority: 1 }, "Value for tasks.title cannot contain a NUL character."]
        ];
        for (const [value, message] of cases) {
            await rejectsWith(cell.transaction((db) => db.tasks.insert(value)), message);
        }
        assert.equal(await countTasks(cell), 3);
    });

    test("validates patches", async () => {
        const [row] = await cell.read((db) => db.tasks.withIndex("by_priority").take(1));
        const cases: Array<[Record<string, unknown>, string]> = [
            [{ bogus: 1 }, "Unknown field for tasks: bogus"],
            [{ updatedAt: "now" }, "Nook manages tasks.updatedAt; app code cannot update it directly."],
            [{ title: null }, "Expected tasks.title to be a string."],
            [{ title: undefined }, "Missing value for tasks.title"],
            [{ priority: true }, "Expected tasks.priority to be a number."]
        ];
        for (const [patch, message] of cases) {
            await rejectsWith(cell.transaction((db) => db.tasks.update(row.id, patch)), message);
        }
    });

    test("a patch can clear an optional field and reset a defaulted one", async () => {
        const [row] = await cell.read((db) => db.tasks.withIndex("by_priority").take(1));
        await cell.transaction((db) => db.tasks.update(row.id, { done: true, owner: "user-a" }));
        const { result } = await cell.transaction((db) => db.tasks.update(row.id, { done: undefined, owner: null }));
        assert.equal(result?.done, false);
        assert.equal(result ? Object.hasOwn(result, "owner") : true, false);
        const absent = await cell.read((db) => db.tasks.withIndex("by_owner", (q) => q.eq("owner", null)).collect());
        assert.deepEqual(priorities(absent).sort(), [1, 2, 3]);
    });

    test("an update refreshes updatedAt and moves the row in changed indexes", async () => {
        const [row] = await cell.read((db) => db.tasks.withIndex("by_priority").take(1));
        await new Promise((resolve) => setTimeout(resolve, 3));
        const { result } = await cell.transaction((db) => db.tasks.update(row.id, { priority: 10 }));
        assert.ok(result && result.updatedAt > row.updatedAt);
        assert.equal(result?.createdAt, row.createdAt);
        assert.deepEqual(priorities(await cell.read((db) => db.tasks.withIndex("by_priority").collect())), [2, 3, 10]);
    });
});

describe("limits", () => {
    test("writes", async () => {
        const cell = new StateCell(tasksSchema(), { limits: { maxWrites: 1 } });
        await rejectsWith(cell.transaction(async (db) => {
            await db.tasks.insert({ title: "a", priority: 1 });
            await db.tasks.delete("missing");
        }), "Database writes limit exceeded (1).");
        assert.equal(await countTasks(cell), 0, "the transaction rolled back");
    });

    test("direct gets, hits and misses alike", async () => {
        const cell = await seeded({ limits: { maxDirectGets: 1 } });
        await rejectsWith(cell.read(async (db) => {
            await db.tasks.get("missing");
            await db.tasks.get("missing");
        }), "Database directGets limit exceeded (1).");
    });

    test("scan calls, count included", async () => {
        const cell = await seeded({ limits: { maxScanCalls: 1 } });
        await rejectsWith(cell.read(async (db) => {
            await db.tasks.withIndex("by_priority").count();
            await db.tasks.withIndex("by_priority").first();
        }), "Database scanCalls limit exceeded (1).");
    });

    test("rows read, across scans, gets and update pre-reads", async () => {
        const scans = await seeded({ limits: { maxRowsRead: 2 } });
        await rejectsWith(scans.read((db) => db.tasks.withIndex("by_priority").collect()), "Database rowsRead limit exceeded (2).");
        assert.equal((await scans.read((db) => db.tasks.withIndex("by_priority").take(2))).length, 2);

        const rows = await scans.store.listRows("local", "tasks");
        await rejectsWith(scans.read(async (db) => {
            for (const row of rows) {
                await db.tasks.get(row.id);
            }
        }), "Database rowsRead limit exceeded (2).");
        await rejectsWith(scans.transaction(async (db) => {
            for (const row of rows) {
                await db.tasks.update(row.id, { title: "u" });
            }
        }), "Database rowsRead limit exceeded (2).");
    });

    test("count() charges the counted rows and fails instead of capping", async () => {
        const cell = await seeded({ limits: { maxRowsRead: 2 } });
        await rejectsWith(cell.read((db) => db.tasks.withIndex("by_priority").count()), "Database rowsRead limit exceeded (2).");
        assert.equal(await cell.read((db) => db.tasks.withIndex("by_priority", (q) => q.lte("priority", 2)).count()), 2);
    });

    test("rows returned, across terminals", async () => {
        const cell = await seeded({ limits: { maxRowsReturned: 2 } });
        await rejectsWith(cell.read(async (db) => {
            await db.tasks.withIndex("by_priority").take(2);
            await db.tasks.withIndex("by_priority").take(1);
        }), "Database rowsReturned limit exceeded (2).");
    });

    test("bytes read", async () => {
        const cell = await seeded({ limits: { maxBytesRead: 10 } });
        const id = (await cell.store.listRows("local", "tasks", 1))[0].id;
        await rejectsWith(cell.read((db) => db.tasks.get(id)), "Database bytesRead limit exceeded (10).");
        await rejectsWith(cell.read((db) => db.tasks.withIndex("by_priority").first()), "Database bytesRead limit exceeded (10).");
    });

    test("bytes read include defaults filled into stored rows", async () => {
        const before = { notes: table({ title: string() }) };
        const after = { notes: table({ title: string(), note: string().default("x".repeat(100)) }) };
        const cell = new StateCell(before);
        await cell.transaction((db) => db.notes.insert({ title: "t" }));
        await cell.updateSchema(after);
        const [stored] = await cell.store.listRows("local", "notes");
        const storedBytes = Buffer.byteLength(JSON.stringify(stored));
        const materializedBytes = Buffer.byteLength(JSON.stringify({ ...stored, note: "x".repeat(100) }));
        cell.limits = { maxBytesRead: storedBytes };
        await rejectsWith(cell.read((db) => db.notes.withIndex("by_creation").collect()), `Database bytesRead limit exceeded (${storedBytes}).`);
        cell.limits = { maxBytesRead: materializedBytes };
        assert.equal((await cell.read((db) => db.notes.withIndex("by_creation").collect()))[0].note, "x".repeat(100));
    });

    test("value bytes apply to changed fields only", async () => {
        const cell = new StateCell(tasksSchema(), { limits: { maxValueBytes: 5 } });
        await rejectsWith(cell.transaction((db) => db.tasks.insert({ title: "toolong", priority: 1 })), "Value for tasks.title exceeds 5 bytes.");
        cell.limits = {};
        const { result: row } = await cell.transaction((db) => db.tasks.insert({ title: "toolong", priority: 1 }));
        cell.limits = { maxValueBytes: 5 };
        const { result: kept } = await cell.transaction((db) => db.tasks.update(row.id, { priority: 2 }));
        assert.equal(kept?.title, "toolong", "an oversized field that did not change can stay");
        await rejectsWith(cell.transaction((db) => db.tasks.update(row.id, { title: "longer" })), "Value for tasks.title exceeds 5 bytes.");
        await rejectsWith(cell.transaction((db) => db.tasks.update(row.id, { title: "😀😀" })), "Value for tasks.title exceeds 5 bytes.");
    });

    test("index key bytes", async () => {
        const cell = new StateCell(tasksSchema(), { limits: { maxIndexKeyBytes: 20 } });
        await rejectsWith(cell.transaction((db) => db.tasks.insert({ title: "a", priority: 1 })), "Encoded index key exceeds 20 bytes.");
        assert.deepEqual(await cell.read((db) => db.tasks.withIndex("by_priority", (q) => q.eq("priority", 1)).collect()), [], "a 10-byte bound fits");
        await rejectsWith(cell.read((db) => db.tasks.withIndex("by_owner", (q) => q.eq("owner", "x".repeat(17))).collect()), "Encoded index key exceeds 20 bytes.");
    });
});

describe("handler failures", () => {
    test("a failed operation poisons every later one, even if the handler catches it", async () => {
        const cell = new StateCell(tasksSchema());
        const seen: string[] = [];
        await rejectsWith(cell.transaction(async (db) => {
            await db.tasks.insert({ title: "a", priority: 1 });
            await db.tasks.insert({ bogus: 1 }).catch((error: Error) => seen.push(error.message));
            await db.tasks.insert({ title: "b", priority: 2 }).catch((error: Error) => seen.push(error.message));
            return "handler finished";
        }), "Unknown field for tasks: bogus");
        assert.deepEqual(seen, ["Unknown field for tasks: bogus", "Unknown field for tasks: bogus"]);
        assert.equal(await countTasks(cell), 0);
    });

    test("operations the handler did not await still run before commit", async () => {
        const cell = new StateCell(tasksSchema());
        await cell.transaction(async (db) => {
            void db.tasks.insert({ title: "a", priority: 1 });
            void db.tasks.insert({ title: "b", priority: 2 });
            return null;
        });
        assert.equal(await countTasks(cell), 2);
    });

    test("a throwing handler rolls the transaction back", async () => {
        const cell = new StateCell(tasksSchema());
        await rejectsWith(cell.transaction(async (db) => {
            await db.tasks.insert({ title: "a", priority: 1 });
            throw new Error("handler failed");
        }), "handler failed");
        assert.equal(await countTasks(cell), 0);
    });

    test("authorize runs before the handler and can refuse", async () => {
        const cell = await seeded();
        let ran = false;
        await rejectsWith(cell.read(() => {
            ran = true;
        }, undefined, async () => {
            throw new Error("denied");
        }), "denied");
        await rejectsWith(cell.transaction(() => {
            ran = true;
        }, async () => {
            throw new Error("denied");
        }), "denied");
        assert.equal(ran, false);
    });
});

describe("schema checks", () => {
    test("a session built for another schema must retry", async () => {
        const cell = new StateCell(tasksSchema());
        await cell.activation;
        const stale = cell.session(undefined, { other: table({ a: string() }) });
        await rejectsWith(stale.read(async () => 1), "Database schema changed. Retry this operation.");
        await rejectsWith(stale.write(async () => 1), "Database schema changed. Retry this operation.");
    });

    test("an empty manifest may run against a store with no schema yet", async () => {
        const store = new MemoryAppStore();
        const empty = new DatabaseSession({ cursorSecret: "s", appId: "d", manifest: manifestOf({}), store });
        assert.equal(await empty.read(async () => "ok"), "ok");
        const nonEmpty = new DatabaseSession({ cursorSecret: "s", appId: "d", manifest: manifestOf(tasksSchema()), store });
        await rejectsWith(nonEmpty.read(async () => "ok"), "Database schema changed. Retry this operation.");
    });
});

describe("metrics", () => {
    test("a read records what it scanned", async () => {
        const cell = await seeded();
        await cell.read((db) => db.tasks.withIndex("by_priority").take(2), "listTasks");
        const metric = await lastMetric(cell);
        assert.ok(metric);
        assert.equal(metric.operation, "take");
        assert.equal(metric.index, "by_priority");
        assert.equal(metric.table, "tasks");
        assert.equal(metric.queryName, "listTasks");
        assert.equal(metric.rowsRead, 2);
        assert.equal(metric.rowsReturned, 2);
        assert.equal(metric.scanCalls, 1);
        assert.equal(metric.cursor, false);
        assert.equal(metric.fullScan, false);
        assert.equal(metric.writes, 0);
        assert.ok(metric.bytesRead > 0);
        assert.ok(metric.durationMs >= 0);
    });

    test("a committed write counts real writes and a rollback counts none", async () => {
        const cell = new StateCell(tasksSchema());
        await cell.transaction(async (db) => {
            await db.tasks.insert({ title: "a", priority: 1 });
            await db.tasks.delete("missing");
        });
        assert.equal((await lastMetric(cell))?.writes, 1);
        await cell.transaction(async (db) => {
            await db.tasks.insert({ title: "b", priority: 2 });
            throw new Error("rollback");
        }).catch(() => undefined);
        const rolledBack = await lastMetric(cell);
        assert.equal(rolledBack?.operation, "insert");
        assert.equal(rolledBack?.writes, 0);
    });

    test("metrics failures never change the result", async () => {
        class QueueingStore extends MemoryAppStore {
            queued: DatabaseMetrics[] = [];
            queueMetrics(_appId: string, metrics: DatabaseMetrics): void {
                this.queued.push(metrics);
                throw new Error("queue full");
            }
        }
        class FailingStore extends MemoryAppStore {
            override async recordMetrics(): Promise<void> {
                throw new Error("metrics down");
            }
        }
        for (const store of [new QueueingStore(), new FailingStore()]) {
            const session = new DatabaseSession({ cursorSecret: "s", appId: "d", manifest: manifestOf({}), store });
            assert.equal(await session.read(async () => "ok"), "ok");
            assert.equal(((await store.inspect("d")) as Inspection).metrics.length, 0);
        }
    });

    test("readTracked can report the snapshot version and read budget", async () => {
        const cell = await seeded();
        const outcome = await cell.session().readTracked((db) => db.tasks.withIndex("by_priority").take(1), { includeVersion: true });
        assert.equal(outcome.version, 2, "schema activation is version 1, the seed transaction version 2");
        assert.deepEqual(outcome.readMetrics, { bytesRead: outcome.readMetrics?.bytesRead, rowsRead: 1, rowsReturned: 1, directGets: 0, scanCalls: 1 });
        assert.deepEqual(outcome.readTables, ["tasks"]);
        const plain = await cell.session().readTracked(async () => 1);
        assert.deepEqual(Object.keys(plain).sort(), ["readTables", "result"]);
    });
});

describe("guest reference transfer", () => {
    async function withGuestRows(count: number): Promise<StateCell> {
        const cell = new StateCell(tasksSchema());
        await cell.transaction(async (db) => {
            for (let index = 0; index < count; index += 1) {
                await db.tasks.insert({ title: "guest", priority: index, owner: "guest-1" });
            }
            await db.tasks.insert({ title: "other", priority: -1, owner: "user-2" });
            await db.tasks.insert({ title: "none", priority: -2 });
        });
        return cell;
    }
    const owners = async (cell: StateCell, owner: string): Promise<Row[]> =>
        cell.read((db) => db.tasks.withIndex("by_owner", (q) => q.eq("owner", owner)).collect());

    test("rewrites every userId field that names the guest, across scan pages", async () => {
        const cell = await withGuestRows(501);
        const session = cell.session();
        const outcome = await cell.store.write("local", {}, (tx) => session.transferUserReferences(tx, "guest-1", "account-1"));
        assert.deepEqual(outcome, { changedTables: ["tasks"] });
        assert.equal((await owners(cell, "account-1")).length, 501);
        assert.equal((await owners(cell, "guest-1")).length, 0);
        assert.equal((await owners(cell, "user-2")).length, 1);
    });

    test("does nothing when the ids match", async () => {
        const cell = await withGuestRows(1);
        const session = cell.session();
        assert.deepEqual(await cell.store.write("local", {}, (tx) => session.transferUserReferences(tx, "guest-1", "guest-1")), { changedTables: [] });
    });

    test("validates ids, schema and deadline", async () => {
        const cell = await withGuestRows(1);
        const session = cell.session();
        const transfer = (guest: string, account: string, deadlineAt?: number, target: DatabaseSession = session) =>
            cell.store.write("local", {}, (tx) => target.transferUserReferences(tx, guest, account, deadlineAt === undefined ? {} : { deadlineAt }));
        await rejectsWith(transfer("", "a"), "Expected guest user ID to be a non-empty user ID.");
        await rejectsWith(transfer("g", ""), "Expected account user ID to be a non-empty user ID.");
        await rejectsWith(transfer("guest-1", "a", Date.now() - 1), "Database transaction timed out.");
        await rejectsWith(transfer("guest-1", "a", undefined, cell.session(undefined, { other: table({ a: string() }) })), "Database schema changed during guest upgrade.");
        assert.equal((await owners(cell, "guest-1")).length, 1);
    });

    test("writeInTransaction commits with the surrounding write", async () => {
        const cell = new StateCell(tasksSchema());
        const session = cell.session();
        const outcome = await cell.store.write("local", {}, (tx) => session.writeInTransaction(tx, (db) => db.tasks.insert({ title: "a", priority: 1 })));
        assert.deepEqual(outcome.changedTables, ["tasks"]);
        assert.equal(await countTasks(cell), 1);
    });
});
