import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { assertTableDeletions, DestructiveSchemaChangeError, MemoryAppStore, parseTableDeletions, string, table } from "../../dist/database/index.js";
import { StateCell } from "../../dist/runtime.js";
import { manifestOf } from "./fixtures.ts";

const invalidEntry = "Each deleteTables confirmation needs a unique table name and a positive safe integer rowCount.";
const messageTail = " Keep these tables to preserve their data. To delete them permanently, use a Nook CLI version that supports --delete-table and repeat --delete-table TABLE=COUNT for each affected table.";
const messageHead = "Deploy rejected before changes. Table deletion confirmations must match the omitted populated tables and their current row counts.";

describe("parseTableDeletions", () => {
    test("treats undefined as no confirmations", () => {
        assert.deepEqual(parseTableDeletions(undefined), []);
    });

    test("returns clean copies of valid confirmations", () => {
        assert.deepEqual(parseTableDeletions([{ table: "a", rowCount: 2 }, { rowCount: 1, table: "b" }]), [
            { table: "a", rowCount: 2 },
            { table: "b", rowCount: 1 }
        ]);
    });

    test("requires an array", () => {
        for (const value of [null, {}, "a=1"]) {
            assert.throws(() => parseTableDeletions(value), { message: "deleteTables must be an array of { table, rowCount } confirmations." });
        }
    });

    test("rejects bad entries", () => {
        const cases: unknown[][] = [
            [null],
            [["a", 1]],
            [{ table: "", rowCount: 1 }],
            [{ table: 1, rowCount: 1 }],
            [{ table: "a", rowCount: 0 }],
            [{ table: "a", rowCount: 1.5 }],
            [{ table: "a", rowCount: "1" }],
            [{ table: "a", rowCount: Number.MAX_SAFE_INTEGER + 1 }],
            [{ table: "a", rowCount: 1, force: true }],
            [{ table: "a", rowCount: 1 }, { table: "a", rowCount: 2 }]
        ];
        for (const value of cases) {
            assert.throws(() => parseTableDeletions(value), { message: invalidEntry }, JSON.stringify(value));
        }
    });
});

describe("assertTableDeletions", () => {
    test("passes when confirmations name exactly the omitted tables and counts", () => {
        assert.doesNotThrow(() => assertTableDeletions([], undefined));
        assert.doesNotThrow(() => assertTableDeletions([{ table: "a", rowCount: 3 }, { table: "b", rowCount: 1 }], [{ table: "b", rowCount: 1 }, { table: "a", rowCount: 3 }]));
    });

    test("throws DestructiveSchemaChangeError on a missing, wrong or extra confirmation", () => {
        const omitted = [{ table: "a", rowCount: 3 }, { table: "b", rowCount: 1 }];
        for (const confirmations of [undefined, [{ table: "a", rowCount: 3 }], [{ table: "a", rowCount: 2 }, { table: "b", rowCount: 1 }]]) {
            assert.throws(() => assertTableDeletions(omitted, confirmations), (error: unknown) => {
                assert.ok(error instanceof DestructiveSchemaChangeError);
                assert.equal(error.name, "DestructiveSchemaChangeError");
                assert.equal(error.code, "DESTRUCTIVE_SCHEMA_CHANGE");
                assert.deepEqual(error.tables, omitted);
                assert.equal(error.message, `${messageHead} Affected tables: a: 3 rows, b: 1 rows.${messageTail}`);
                return true;
            });
        }
    });

    test("says no populated table is omitted when a confirmation has nothing to match", () => {
        assert.throws(() => assertTableDeletions([], [{ table: "a", rowCount: 1 }]), {
            name: "DestructiveSchemaChangeError",
            message: `${messageHead} No populated tables are omitted.${messageTail}`
        });
    });

    test("validates confirmations before comparing them", () => {
        assert.throws(() => assertTableDeletions([], [{ table: "a", rowCount: 0 }]), { message: invalidEntry });
    });
});

describe("schema activation with omitted tables", () => {
    const both = { keep: table({ a: string() }), drop: table({ a: string() }), empty: table({ a: string() }) };
    const onlyKeep = { keep: table({ a: string() }) };

    async function populated(): Promise<StateCell> {
        const cell = new StateCell(both);
        await cell.transaction(async (db) => {
            await db.keep.insert({ a: "k" });
            await db.drop.insert({ a: "x" });
            await db.drop.insert({ a: "y" });
        });
        return cell;
    }

    test("refuses to drop a populated table without confirmation and keeps its rows", async () => {
        const cell = await populated();
        await assert.rejects(cell.store.activateSchema("local", manifestOf(onlyKeep)), (error: unknown) => {
            assert.ok(error instanceof DestructiveSchemaChangeError);
            assert.deepEqual(error.tables, [{ table: "drop", rowCount: 2 }]);
            return true;
        });
        assert.equal(await cell.store.countRows("local", "drop"), 2);
    });

    test("drops a confirmed table and silently drops an empty one", async () => {
        const cell = await populated();
        const before = await cell.store.resourceUsage("local");
        await cell.store.activateSchema("local", manifestOf(onlyKeep), [{ table: "drop", rowCount: 2 }]);
        assert.equal(await cell.store.countRows("local", "drop"), 0);
        assert.equal(await cell.store.countRows("local", "keep"), 1);
        const report = (await cell.store.inspect("local")) as { indexes: Array<{ table: string }> };
        assert.equal(report.indexes.some((index) => index.table === "empty"), false);
        assert.equal((await cell.store.resourceUsage("local")).stateRows, before.stateRows - 2);
    });

    test("rejects a confirmation with a stale row count", async () => {
        const cell = await populated();
        await assert.rejects(cell.store.activateSchema("local", manifestOf(onlyKeep), [{ table: "drop", rowCount: 1 }]), DestructiveSchemaChangeError);
    });

    test("in dev, updateSchema cannot confirm, so the old schema stays active", async () => {
        const cell = await populated();
        let activated = false;
        await assert.rejects(cell.updateSchema(onlyKeep, () => {
            activated = true;
        }), DestructiveSchemaChangeError);
        assert.equal(activated, false);
        assert.deepEqual(cell.listTables(), ["drop", "empty", "keep"]);
        const rows = await cell.read((db) => db.drop.withIndex("by_creation").collect());
        assert.equal(rows.length, 2);
    });

    test("a memory store with no rows needs no confirmation", async () => {
        const store = new MemoryAppStore();
        await store.activateSchema("d", manifestOf(both));
        await store.activateSchema("d", manifestOf(onlyKeep));
        assert.equal((await store.read("d", (tx) => tx.schemaHash?.() ?? Promise.resolve(null))), "sha256:test");
    });
});
