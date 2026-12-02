import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { createReadDatabaseApi, createWriteDatabaseApi, QueryBuilder, ReadTableApi, WriteTableApi } from "../../dist/database/index.js";
import type { DatabaseExecutor, DatabaseOperation, IndexRange, ReadDatabase, Row } from "../../dist/database/index.js";
import { StateCell } from "../../dist/runtime.js";
import { priorities, rejectsWith, tasksSchema } from "./fixtures.ts";

function recordingExecutor(reply: unknown = []): { executor: DatabaseExecutor; operations: DatabaseOperation[] } {
    const operations: DatabaseOperation[] = [];
    return {
        executor: {
            execute: async (operation) => {
                operations.push(operation);
                return reply;
            }
        },
        operations
    };
}

const finiteError = (path: string): string => `Expected ${path} to be a finite number. NaN and Infinity cannot be stored.`;

describe("query builder", () => {
    test("turns withIndex ranges and terminals into operations", async () => {
        const { executor, operations } = recordingExecutor();
        const tasks = new ReadTableApi(executor, "tasks");
        const query = tasks.withIndex("by_done_priority", (q) => q.eq("done", false).gt("priority", 1).lte("priority", 4));
        await query.order("desc").take(3);
        await query.first();
        await query.paginate({ cursor: null, numItems: 2 });
        await query.collect();
        await tasks.get("row-1");
        const plan = {
            clauses: [
                { field: "done", op: "eq", value: false },
                { field: "priority", op: "gt", value: 1 },
                { field: "priority", op: "lte", value: 4 }
            ],
            index: "by_done_priority",
            order: "asc",
            table: "tasks"
        };
        assert.deepEqual(operations, [
            { kind: "query", plan: { ...plan, order: "desc" }, terminal: { count: 3, kind: "take" } },
            { kind: "query", plan, terminal: { kind: "first" } },
            { kind: "query", plan, terminal: { kind: "paginate", options: { cursor: null, numItems: 2 } } },
            { kind: "query", plan, terminal: { kind: "collect" } },
            { id: "row-1", kind: "get", table: "tasks" }
        ]);
    });

    test("withIndex without a callback has no clauses, and each range call returns a new builder", () => {
        const { executor } = recordingExecutor();
        const tasks = new ReadTableApi(executor, "tasks");
        assert.deepEqual(tasks.withIndex("by_creation").plan, { clauses: [], index: "by_creation", order: "asc", table: "tasks" });
        let saved: IndexRange | undefined;
        const first = tasks.withIndex("by_priority", (q) => {
            saved = q;
            return q.gte("priority", 1);
        });
        const reused = tasks.withIndex("by_priority", () => saved!.lt("priority", 9));
        assert.deepEqual(first.plan.clauses, [{ field: "priority", op: "gte", value: 1 }]);
        assert.deepEqual(reused.plan.clauses, [{ field: "priority", op: "lt", value: 9 }]);
    });

    test("rejects a callback that does not return the range builder", () => {
        const tasks = new ReadTableApi(recordingExecutor().executor, "tasks");
        assert.throws(() => tasks.withIndex("by_priority", () => ({}) as IndexRange), {
            message: `withIndex("by_priority") callback must return the provided range builder.`
        });
    });

    test("rejects an unknown order", () => {
        const query = new QueryBuilder(recordingExecutor().executor, { clauses: [], index: "by_creation", order: "asc", table: "tasks" });
        assert.throws(() => query.order("up" as "asc"), { message: `Query order must be "asc" or "desc".` });
    });

    test("rejects NaN and Infinity before they reach the executor", () => {
        const { executor, operations } = recordingExecutor();
        const tasks = new WriteTableApi(executor, "tasks");
        assert.throws(() => tasks.withIndex("by_priority", (q) => q.eq("priority", Number.NaN)), { message: finiteError("tasks.priority") });
        assert.throws(() => tasks.insert({ priority: Number.POSITIVE_INFINITY }), { message: finiteError("tasks.priority") });
        assert.throws(() => tasks.update("row-1", { priority: Number.NEGATIVE_INFINITY }), { message: finiteError("tasks.priority") });
        assert.deepEqual(operations, []);
    });

    test("sends insert, update and delete operations", async () => {
        const { executor, operations } = recordingExecutor();
        const tasks = new WriteTableApi(executor, "tasks");
        await tasks.insert({ title: "a" });
        await tasks.update("row-1", { title: "b" });
        await tasks.delete("row-1");
        assert.deepEqual(operations, [
            { kind: "insert", table: "tasks", value: { title: "a" } },
            { id: "row-1", kind: "update", patch: { title: "b" }, table: "tasks" },
            { id: "row-1", kind: "delete", table: "tasks" }
        ]);
    });

    test("count() needs a host that returns a count", async () => {
        const count = (reply: unknown) => new ReadTableApi(recordingExecutor(reply).executor, "tasks").withIndex("by_creation").count();
        assert.equal(await count(7), 7);
        assert.equal(await count(0), 0);
        for (const reply of [[], -1, 1.5, "3", null]) {
            await rejectsWith(count(reply), "Expected count() to return a non-negative safe integer.");
        }
    });

    test("the unindexed calls throw and name what to use instead", () => {
        const tasks = new ReadTableApi(recordingExecutor().executor, "tasks");
        assert.throws(() => tasks.where(), { message: "where() is not part of the database API: it would read the whole table. Declare an index and use withIndex()." });
        assert.throws(() => tasks.orderBy(), { message: "orderBy() is not part of the database API: it would sort the whole table in memory. Use index traversal with order()." });
        assert.throws(() => tasks.limit(), { message: "limit() is not part of the database API. Use take(), first(), or paginate()." });
        assert.throws(() => tasks.all(), { message: "all() is not part of the database API. Use collect(), take(), first(), or paginate()." });
    });

    test("database APIs expose one table API per schema table", () => {
        const { executor } = recordingExecutor();
        const read = createReadDatabaseApi({ a: {}, b: {} }, executor);
        const write = createWriteDatabaseApi({ a: {} }, executor);
        assert.deepEqual(Object.keys(read), ["a", "b"]);
        assert.ok(read.a instanceof ReadTableApi && !(read.a instanceof WriteTableApi));
        assert.ok(write.a instanceof WriteTableApi);
        assert.equal(write.a.table, "a");
        assert.deepEqual(createReadDatabaseApi(undefined as unknown as Record<string, unknown>, executor), {});
    });
});

describe("query execution", () => {
    let cell: StateCell;
    const read = <T>(fn: (db: ReadDatabase, executor: DatabaseExecutor) => Promise<T>): Promise<T> => cell.read(fn);

    beforeEach(async () => {
        cell = new StateCell(tasksSchema());
        await cell.transaction(async (db) => {
            await db.tasks.insert({ title: "three", priority: 3, owner: "user-b" });
            await db.tasks.insert({ title: "one", priority: 1, done: true });
            await db.tasks.insert({ title: "two", priority: 2, owner: "user-a" });
            await db.tasks.insert({ title: "five", priority: 5, done: true, owner: null });
            await db.tasks.insert({ title: "four", priority: 4 });
        });
    });

    test("walks an index in ascending or descending order", async () => {
        assert.deepEqual(priorities(await read((db) => db.tasks.withIndex("by_priority").collect())), [1, 2, 3, 4, 5]);
        assert.deepEqual(priorities(await read((db) => db.tasks.withIndex("by_priority").order("desc").collect())), [5, 4, 3, 2, 1]);
    });

    test("filters with eq, gt, gte, lt and lte", async () => {
        const range = (fn: (q: IndexRange) => IndexRange) => read((db) => db.tasks.withIndex("by_priority", fn).collect()).then(priorities);
        assert.deepEqual(await range((q) => q.eq("priority", 3)), [3]);
        assert.deepEqual(await range((q) => q.gt("priority", 3)), [4, 5]);
        assert.deepEqual(await range((q) => q.gte("priority", 3)), [3, 4, 5]);
        assert.deepEqual(await range((q) => q.lt("priority", 3)), [1, 2]);
        assert.deepEqual(await range((q) => q.lte("priority", 3)), [1, 2, 3]);
        assert.deepEqual(await range((q) => q.gt("priority", 1).lt("priority", 5)), [2, 3, 4]);
        assert.deepEqual(await range((q) => q.eq("priority", 2.5)), []);
    });

    test("uses equality prefixes then a range on the next field", async () => {
        const open = await read((db) => db.tasks.withIndex("by_done_priority", (q) => q.eq("done", false)).collect());
        assert.deepEqual(priorities(open), [2, 3, 4]);
        const doneDesc = await read((db) => db.tasks.withIndex("by_done_priority", (q) => q.eq("done", true).gte("priority", 2)).order("desc").collect());
        assert.deepEqual(priorities(doneDesc), [5]);
    });

    test("fills defaults and leaves absent optionals out of returned rows", async () => {
        const four = await read((db) => db.tasks.withIndex("by_priority", (q) => q.eq("priority", 4)).first());
        assert.ok(four);
        assert.equal(four.done, false);
        assert.equal(Object.hasOwn(four, "owner"), false);
        assert.equal(typeof four.id, "string");
        assert.equal(four.createdAt, four.updatedAt);
    });

    test("eq(field, null) matches rows where an optional field is absent", async () => {
        const absent = await read((db) => db.tasks.withIndex("by_owner", (q) => q.eq("owner", null)).collect());
        assert.deepEqual(priorities(absent).sort(), [1, 4, 5]);
        const named = await read((db) => db.tasks.withIndex("by_owner", (q) => q.eq("owner", "user-a")).collect());
        assert.deepEqual(priorities(named), [2]);
    });

    test("range bounds never match absent optional values", async () => {
        const below = await read((db) => db.tasks.withIndex("by_owner", (q) => q.lt("owner", "user-z")).collect());
        assert.deepEqual(priorities(below), [2, 3]);
        const above = await read((db) => db.tasks.withIndex("by_owner", (q) => q.gte("owner", "a")).collect());
        assert.deepEqual(priorities(above), [2, 3]);
        await rejectsWith(read((db) => db.tasks.withIndex("by_owner", (q) => q.gte("owner", "")).collect()), "Expected tasks.owner to be a non-empty user ID.");
    });

    test("take, first and an empty first", async () => {
        assert.deepEqual(priorities(await read((db) => db.tasks.withIndex("by_priority").take(2))), [1, 2]);
        assert.deepEqual(await read((db) => db.tasks.withIndex("by_priority").take(0)), []);
        assert.equal((await read((db) => db.tasks.withIndex("by_priority").order("desc").first()))?.priority, 5);
        assert.equal(await read((db) => db.tasks.withIndex("by_priority", (q) => q.gt("priority", 9)).first()), null);
    });

    test("count() counts a range", async () => {
        assert.equal(await read((db) => db.tasks.withIndex("by_priority", (q) => q.gte("priority", 2)).count()), 4);
        assert.equal(await read((db) => db.tasks.withIndex("by_creation").count()), 5);
    });

    test("rejects ranges that do not follow the index", async () => {
        const fails = (index: string, fn: (q: IndexRange) => IndexRange, message: string) =>
            rejectsWith(read((db) => db.tasks.withIndex(index, fn).collect()), message);
        await fails("by_priority", (q) => q.eq("title", "x"), "Index tasks.by_priority expected field priority, received title.");
        await fails("by_done_priority", (q) => q.eq("priority", 1), "Index tasks.by_done_priority expected field done, received priority.");
        await fails("by_done_priority", (q) => q.gt("done", false).eq("priority", 1), "Index ranges may use equality fields followed by bounds on one next field.");
        await fails("by_done_priority", (q) => q.gt("done", false).gt("priority", 1), "Index ranges may use equality fields followed by bounds on one next field.");
        await fails("by_priority", (q) => q.gt("priority", 1).gt("priority", 2), "Duplicate gt bound for tasks.priority.");
        await fails("by_priority", (q) => q.gt("priority", 1).gte("priority", 2), "Index range has more than one lower bound for tasks.priority.");
        await fails("by_priority", (q) => q.lt("priority", 1).lte("priority", 2), "Index range has more than one upper bound for tasks.priority.");
        await fails("by_priority", (q) => q.eq("priority", "3"), "Expected tasks.priority to be a number.");
        await fails("by_priority", (q) => q.gt("priority", null), "Expected tasks.priority to be a number.");
        await fails("by_priority", (q) => q.eq("priority", null), "Expected tasks.priority to be a number.");
        await fails("by_owner", (q) => q.gt("owner", null), "Expected tasks.owner to be a string.");
        await fails("nope", (q) => q, "Unknown index tasks.nope.");
    });

    test("rejects bad take and paginate sizes and a bad order", async () => {
        await rejectsWith(read((db) => db.tasks.withIndex("by_priority").take(1001)), "take count must be an integer between 0 and 1000.");
        await rejectsWith(read((db) => db.tasks.withIndex("by_priority").take(1.5)), "take count must be an integer between 0 and 1000.");
        await rejectsWith(read((db) => db.tasks.withIndex("by_priority").take(-1)), "take count must be an integer between 0 and 1000.");
        await rejectsWith(read((db) => db.tasks.withIndex("by_priority").paginate({ cursor: null, numItems: 0 })), "pagination numItems must be an integer between 1 and 1000.");
        await rejectsWith(read((db) => db.tasks.withIndex("by_priority").paginate({ cursor: null, numItems: 1001 })), "pagination numItems must be an integer between 1 and 1000.");
        await rejectsWith(read((db, executor) => executor.execute({
            kind: "query",
            plan: { clauses: [], index: "by_priority", order: "sideways" as "asc", table: "tasks" },
            terminal: { kind: "collect" }
        })), "Invalid query order: sideways");
    });

    test("collect() refuses more rows than the return limit", async () => {
        const small = new StateCell(tasksSchema(), { limits: { maxRowsReturned: 2 } });
        await small.transaction(async (db) => {
            for (const priority of [1, 2, 3]) {
                await db.tasks.insert({ title: "t", priority });
            }
        });
        await rejectsWith(small.read((db) => db.tasks.withIndex("by_priority").collect()), "collect() exceeded the 2 row return limit. Use paginate().");
        assert.deepEqual(priorities(await small.read((db) => db.tasks.withIndex("by_priority", (q) => q.lt("priority", 3)).collect())), [1, 2]);
    });
});

describe("pagination", () => {
    let cell: StateCell;
    type Page = { continueCursor: string | null; isDone: boolean; page: Row[] };

    beforeEach(async () => {
        cell = new StateCell(tasksSchema());
        await cell.transaction(async (db) => {
            for (const priority of [4, 2, 5, 1, 3]) {
                await db.tasks.insert({ title: `p${priority}`, priority });
            }
        });
    });

    async function pages(order: "asc" | "desc", numItems: number): Promise<Page[]> {
        const result: Page[] = [];
        let cursor: string | null = null;
        do {
            const page: Page = await cell.read((db) => db.tasks.withIndex("by_priority").order(order).paginate({ cursor, numItems }));
            result.push(page);
            cursor = page.continueCursor;
        } while (cursor !== null);
        return result;
    }

    test("walks every row once, ascending", async () => {
        const walked = await pages("asc", 2);
        assert.deepEqual(walked.map((page) => priorities(page.page)), [[1, 2], [3, 4], [5]]);
        assert.deepEqual(walked.map((page) => page.isDone), [false, false, true]);
        assert.equal(walked.at(-1)?.continueCursor, null);
    });

    test("walks every row once, descending", async () => {
        assert.deepEqual((await pages("desc", 2)).map((page) => priorities(page.page)), [[5, 4], [3, 2], [1]]);
    });

    test("an exact final page is done with no cursor", async () => {
        const walked = await pages("asc", 5);
        assert.equal(walked.length, 1);
        assert.equal(walked[0].isDone, true);
        assert.equal(walked[0].continueCursor, null);
    });

    test("a cursor is a position, so rows added between pages appear and none repeat", async () => {
        const first: Page = await cell.read((db) => db.tasks.withIndex("by_priority").paginate({ cursor: null, numItems: 2 }));
        await cell.transaction(async (db) => {
            await db.tasks.insert({ title: "p0", priority: 0 });
            await db.tasks.insert({ title: "p2.5", priority: 2.5 });
        });
        const second: Page = await cell.read((db) => db.tasks.withIndex("by_priority").paginate({ cursor: first.continueCursor, numItems: 10 }));
        assert.deepEqual(priorities(second.page), [2.5, 3, 4, 5]);
    });

    test("rejects a cursor from another query, order, cell or schema", async () => {
        const first: Page = await cell.read((db) => db.tasks.withIndex("by_priority").paginate({ cursor: null, numItems: 2 }));
        const cursor = first.continueCursor;
        assert.ok(cursor);
        const mismatch = "Pagination cursor does not match this query.";
        await rejectsWith(cell.read((db) => db.tasks.withIndex("by_priority").order("desc").paginate({ cursor, numItems: 2 })), mismatch);
        await rejectsWith(cell.read((db) => db.tasks.withIndex("by_priority", (q) => q.gt("priority", 0)).paginate({ cursor, numItems: 2 })), mismatch);
        await rejectsWith(cell.read((db) => db.tasks.withIndex("by_done_priority").paginate({ cursor, numItems: 2 })), mismatch);

        const other = new StateCell(tasksSchema());
        await rejectsWith(other.read((db) => db.tasks.withIndex("by_priority").paginate({ cursor, numItems: 2 })), "Pagination cursor authentication failed.");
        await rejectsWith(cell.read((db) => db.tasks.withIndex("by_priority").paginate({ cursor: "v1.x.y", numItems: 2 })), "Pagination cursor authentication failed.");
        await rejectsWith(cell.read((db) => db.tasks.withIndex("by_priority").paginate({ cursor: "garbage", numItems: 2 })), "Malformed pagination cursor.");

        const changed = tasksSchema();
        changed.notes = tasksSchema().tasks;
        await cell.updateSchema(changed);
        await rejectsWith(cell.read((db) => db.tasks.withIndex("by_priority").paginate({ cursor, numItems: 2 })), "Pagination cursor belongs to a stale schema.");
    });

    test("a cursor is a key position, so a cell with the same secret resumes after that key", async () => {
        const shared = { cursorSecret: "shared-secret" };
        const left = new StateCell(tasksSchema(), shared);
        const right = new StateCell(tasksSchema(), shared);
        for (const target of [left, right]) {
            await target.transaction(async (db) => {
                for (const priority of [1, 2, 3]) {
                    await db.tasks.insert({ title: "t", priority });
                }
            });
            // Index keys end with createdAt, so the right cell's rows must be stamped later.
            await new Promise((resolve) => setTimeout(resolve, 3));
        }
        const first: Page = await left.read((db) => db.tasks.withIndex("by_priority").paginate({ cursor: null, numItems: 1 }));
        const next: Page = await right.read((db) => db.tasks.withIndex("by_priority").paginate({ cursor: first.continueCursor, numItems: 5 }));
        assert.deepEqual(priorities(next.page), [1, 2, 3], "the right cell's priority-1 row sorts after the left cell's key");
    });
});
