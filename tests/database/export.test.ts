import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
    DATABASE_BACKUP_VERSION,
    DATABASE_EXPORT_CONSISTENCY,
    DATABASE_EXPORT_PAGE_SIZE,
    DATABASE_EXPORT_PAGE_SIZE_MAX,
    DATABASE_EXPORT_ROW_ORDER,
    DATABASE_EXPORT_TABLE_ORDER,
    DatabaseExportCursorError,
    DatabaseExportSchemaChangedError,
    databaseExportPageLimit,
    isDatabaseExportCursorError,
    scanDatabaseExportPage,
    string,
    table
} from "../../dist/database/index.js";
import type { AppStore, DatabaseExportPage, DatabaseExportPageRequest, StoredRow } from "../../dist/database/index.js";
import { StateCell } from "../../dist/runtime.js";
import { tasksSchema } from "./fixtures.ts";

const secret = "export-secret";

async function cellWith(count: number): Promise<StateCell> {
    const cell = new StateCell(tasksSchema(), { cursorSecret: secret });
    for (let start = 0; start < count; start += 1000) {
        await cell.transaction(async (db) => {
            for (let index = start; index < Math.min(count, start + 1000); index += 1) {
                await db.tasks.insert({ title: `t${index}`, priority: index });
            }
        });
    }
    return cell;
}
function request(cell: StateCell, overrides: Partial<DatabaseExportPageRequest> = {}): DatabaseExportPageRequest {
    return { cursorSecret: secret, appId: cell.appId, schemaHash: cell.manifest().schemaHash, tableName: "tasks", ...overrides };
}
async function exportAll(cell: StateCell, limit: number): Promise<DatabaseExportPage[]> {
    const pages: DatabaseExportPage[] = [];
    let cursor: string | null = null;
    do {
        const page = await scanDatabaseExportPage(cell.store, request(cell, { cursor, limit }));
        pages.push(page);
        cursor = page.cursor;
    } while (cursor !== null);
    return pages;
}
const byCreation = (left: StoredRow, right: StoredRow): number =>
    left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : left.id < right.id ? -1 : left.id > right.id ? 1 : 0;

describe("export constants", () => {
    test("describe the backup format", () => {
        assert.equal(DATABASE_BACKUP_VERSION, 1);
        assert.equal(DATABASE_EXPORT_PAGE_SIZE, 500);
        assert.equal(DATABASE_EXPORT_PAGE_SIZE_MAX, 1000);
        assert.equal(DATABASE_EXPORT_CONSISTENCY, "per_page");
        assert.equal(DATABASE_EXPORT_ROW_ORDER, "by_creation_asc");
        assert.equal(DATABASE_EXPORT_TABLE_ORDER, "name_asc");
    });

    test("page limits default to 500, floor fractions and cap at 1000", () => {
        const cases: Array<[unknown, number]> = [
            [undefined, 500], [null, 500], ["abc", 500], [0, 500], [-5, 500], [0.5, 500], [Number.POSITIVE_INFINITY, 500],
            [1, 1], [10.7, 10], ["20", 20], [1000, 1000], [5000, 1000]
        ];
        for (const [value, expected] of cases) {
            assert.equal(databaseExportPageLimit(value), expected, String(value));
        }
    });
});

describe("scanDatabaseExportPage", () => {
    test("desc pages newest first, and a cursor works only in the direction that made it", async () => {
        const cell = await cellWith(5);
        const newestFirst = (await exportAll(cell, 5))[0].rows.sort(byCreation).reverse().map((row) => row.id);
        const first = await scanDatabaseExportPage(cell.store, request(cell, { direction: "desc", limit: 3 }));
        const second = await scanDatabaseExportPage(cell.store, request(cell, { direction: "desc", limit: 3, cursor: first.cursor }));
        assert.deepEqual([first.rows.length, second.rows.length], [3, 2]);
        assert.deepEqual([...first.rows, ...second.rows].map((row) => row.id), newestFirst);
        assert.equal(second.cursor, null);
        await assert.rejects(scanDatabaseExportPage(cell.store, request(cell, { limit: 3, cursor: first.cursor })), DatabaseExportCursorError);
        const ascending = await scanDatabaseExportPage(cell.store, request(cell, { limit: 3 }));
        await assert.rejects(scanDatabaseExportPage(cell.store, request(cell, { direction: "desc", limit: 3, cursor: ascending.cursor })), DatabaseExportCursorError);
    });

    test("pages through every row once in by_creation order", async () => {
        const cell = await cellWith(5);
        const pages = await exportAll(cell, 2);
        assert.deepEqual(pages.map((page) => page.rows.length), [2, 2, 1]);
        assert.equal(pages.at(-1)?.cursor, null);
        const rows = pages.flatMap((page) => page.rows);
        assert.deepEqual(rows, [...rows].sort(byCreation));
        assert.deepEqual(rows.map((value) => value.priority).sort(), [0, 1, 2, 3, 4]);
    });

    test("an exact final page has no cursor, and an empty table is one empty page", async () => {
        const cell = await cellWith(4);
        assert.deepEqual((await exportAll(cell, 2)).map((page) => [page.rows.length, page.cursor === null]), [[2, false], [2, true]]);
        assert.deepEqual(await scanDatabaseExportPage((await cellWith(0)).store, request(cell)), { cursor: null, rows: [] });
    });

    test("caps a page at 1000 rows", async () => {
        const cell = await cellWith(1001);
        const first = await scanDatabaseExportPage(cell.store, request(cell, { limit: 5000 }));
        assert.equal(first.rows.length, 1000);
        assert.ok(first.cursor);
        const rest = await scanDatabaseExportPage(cell.store, request(cell, { cursor: first.cursor, limit: 5000 }));
        assert.equal(rest.rows.length, 1);
        assert.equal(rest.cursor, null);
    });

    test("exports stored rows without filling defaults", async () => {
        const cell = new StateCell({ notes: table({ text: string() }) }, { cursorSecret: secret });
        await cell.transaction((db) => db.notes.insert({ text: "a" }));
        await cell.updateSchema({ notes: table({ text: string(), mood: string().default("calm") }) });
        const page = await scanDatabaseExportPage(cell.store, request(cell, { tableName: "notes" }));
        assert.equal(page.rows.length, 1);
        assert.equal(Object.hasOwn(page.rows[0], "mood"), false);
        const [read] = await cell.read((db) => db.notes.withIndex("by_creation").collect());
        assert.equal(read.mood, "calm", "queries do fill the default");
    });

    test("rejects cursors it did not issue for this app, table and schema", async () => {
        const cell = await cellWith(3);
        const first = await scanDatabaseExportPage(cell.store, request(cell, { limit: 1 }));
        assert.ok(first.cursor);
        const fails = async (overrides: Partial<DatabaseExportPageRequest>, message: string) => {
            await assert.rejects(scanDatabaseExportPage(cell.store, request(cell, overrides)), (error: unknown) => {
                assert.ok(error instanceof DatabaseExportCursorError);
                assert.equal(error.name, "DatabaseExportCursorError");
                assert.equal(error.message, message);
                assert.equal(isDatabaseExportCursorError(error), true);
                return true;
            });
        };
        await fails({ cursor: "garbage" }, "Database export cursor is malformed or unauthenticated.");
        await fails({ cursor: first.cursor, cursorSecret: "other" }, "Database export cursor is malformed or unauthenticated.");
        await fails({ cursor: first.cursor, schemaHash: "sha256:other" }, "Database export cursor belongs to a stale schema.");
        await fails({ cursor: first.cursor, tableName: "other" }, "Database export cursor does not match this app, table and direction.");
        await fails({ cursor: first.cursor, appId: "other" }, "Database export cursor does not match this app, table and direction.");

        const pagination = await cell.read((db) => db.tasks.withIndex("by_creation").paginate({ cursor: null, numItems: 1 }));
        assert.ok(pagination.continueCursor);
        await fails({ cursor: pagination.continueCursor }, "Database export cursor does not match this app, table and direction.");
    });

    test("rejects an export whose schema changed", async () => {
        const cell = await cellWith(1);
        await assert.rejects(scanDatabaseExportPage(cell.store, request(cell, { schemaHash: "sha256:other" })), (error: unknown) => {
            assert.ok(error instanceof DatabaseExportSchemaChangedError);
            assert.equal(error.name, "DatabaseExportSchemaChangedError");
            assert.equal(error.message, "Database schema changed during export.");
            assert.equal(isDatabaseExportCursorError(error), false);
            return true;
        });
    });

    test("needs a store that reports its schema hash", async () => {
        const store: Pick<AppStore, "read"> = {
            read: (_appId, fn) => fn({
                countIndex: async () => 0,
                get: async () => null,
                getGuestSession: async () => null,
                resolveUserId: async (userId) => userId,
                scanIndex: async () => ({ entries: [], metrics: { bytesRead: 0, rowsRead: 0 } })
            })
        };
        await assert.rejects(scanDatabaseExportPage(store, { cursorSecret: secret, appId: "d", schemaHash: "sha256:x", tableName: "t" }), {
            message: "Database store does not support export schema validation."
        });
    });

    test("recognises export cursor errors by name", () => {
        const lookalike = Object.assign(new Error("x"), { name: "DatabaseExportCursorError" });
        assert.equal(isDatabaseExportCursorError(lookalike), true);
        assert.equal(isDatabaseExportCursorError({ name: "DatabaseExportCursorError" }), false);
        assert.equal(isDatabaseExportCursorError(new Error("x")), false);
    });
});
