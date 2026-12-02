import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { DATABASE_EXPORT_RESPONSE_BYTES_MAX, writeDatabaseExport } from "../../dist/cli/db-export.js";
import { DATABASE_BACKUP_VERSION, DATABASE_EXPORT_CONSISTENCY, DATABASE_EXPORT_ROW_ORDER, DATABASE_EXPORT_TABLE_ORDER, scanDatabaseExportPage, string, table } from "../../dist/database/index.js";
import type { Row } from "../../dist/database/index.js";
import { StateCell } from "../../dist/runtime.js";
import { rejectsWith } from "./fixtures.ts";

// A local stand-in for the dev server's `/__nook/db/export` route. It answers
// with the same bodies the route builds from a StateCell, and turns the route's
// error responses into rejections, as the CLI's fetch helper does.
function exportRoute(cell: StateCell) {
    const paths: string[] = [];
    const fetchJson = async (path: string): Promise<unknown> => {
        paths.push(path);
        const url = new URL(path, "http://localhost");
        const manifest = cell.manifest();
        const tableName = url.searchParams.get("table");
        if (!tableName) {
            return {
                consistency: DATABASE_EXPORT_CONSISTENCY,
                appId: cell.appId,
                nookBackup: DATABASE_BACKUP_VERSION,
                ordering: { rows: DATABASE_EXPORT_ROW_ORDER, tables: DATABASE_EXPORT_TABLE_ORDER },
                schemaHash: manifest.schemaHash,
                tables: cell.listTables()
            };
        }
        return scanDatabaseExportPage(cell.store, {
            cursor: url.searchParams.get("cursor"),
            cursorSecret: cell.cursorSecret,
            appId: cell.appId,
            limit: url.searchParams.get("limit"),
            schemaHash: url.searchParams.get("schemaHash") ?? "",
            tableName
        });
    };
    return { fetchJson, paths };
}
const metadata = (overrides: Record<string, unknown> = {}) => ({
    consistency: "per_page",
    appId: "dep",
    nookBackup: 1,
    ordering: { rows: "by_creation_asc", tables: "name_asc" },
    schemaHash: "sha256:x",
    tables: ["t"],
    ...overrides
});
const storedRow = (id: string, second: number, extra: Record<string, unknown> = {}): Record<string, unknown> => {
    const at = new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
    return { createdAt: at, id, updatedAt: at, ...extra };
};
// Serves fixed metadata, then each page in turn for table "t".
function scripted(pages: unknown[], meta: unknown = metadata()) {
    let next = 0;
    return async (path: string): Promise<unknown> => (path === "/__nook/db/export" ? meta : pages[next++]);
}
const freshDir = () => mkdtempSync(join(tmpdir(), "db-export-test-"));
const fixedNow = () => new Date(Date.UTC(2026, 1, 3, 4, 5, 6, 789));

describe("writeDatabaseExport", () => {
    test("writes the backup format byte for byte", async () => {
        const cell = new StateCell({ notes: table({ text: string() }), empty: table({ text: string() }) });
        const { result: note } = await cell.transaction((db) => db.notes.insert({ text: "hi" }));
        const dir = freshDir();
        const result = await writeDatabaseExport({ fetchJson: exportRoute(cell).fetchJson, now: fixedNow, outputDirectory: dir });
        const schemaHash = cell.manifest().schemaHash;
        assert.equal(readFileSync(result.outPath, "utf8"), [
            "{",
            '  "nookBackup": 1,',
            '  "appId": "local",',
            '  "exportedAt": "2026-02-03T04:05:06.789Z",',
            `  "schemaHash": "${schemaHash}",`,
            '  "ordering": {"tables": "name_asc", "rows": "by_creation_asc"},',
            '  "consistency": "per_page",',
            '  "tables": {',
            '    "empty": [],',
            '    "notes": [',
            `      {"createdAt":"${note.createdAt}","id":"${note.id}","text":"hi","updatedAt":"${note.updatedAt}"}`,
            "    ]",
            "  }",
            "}",
            ""
        ].join("\n"));
        assert.deepEqual(result.counts, { empty: 0, notes: 1 });
        assert.equal(result.total, 1);
        assert.deepEqual(result.metadata, { consistency: "per_page", appId: "local", nookBackup: 1, ordering: { rows: "by_creation_asc", tables: "name_asc" }, schemaHash, tables: ["empty", "notes"] });
    });

    test("names the default file after the app and time, readable by the owner only", async () => {
        const dir = freshDir();
        const result = await writeDatabaseExport({ fetchJson: scripted([], metadata({ appId: "my app/1", tables: [] })), now: fixedNow, outputDirectory: dir });
        assert.equal(result.outPath, join(dir, "nook-backup-my-app-1-2026-02-03T04-05-06-789Z.json"));
        assert.equal(statSync(result.outPath).mode & 0o777, 0o600);
        assert.deepEqual(readdirSync(dir), ["nook-backup-my-app-1-2026-02-03T04-05-06-789Z.json"]);
        assert.deepEqual(JSON.parse(readFileSync(result.outPath, "utf8")).tables, {});
    });

    test("pages 500 rows at a time and keeps by_creation order across pages", async () => {
        const cell = new StateCell({ notes: table({ text: string() }) });
        for (let start = 0; start < 1201; start += 1000) {
            await cell.transaction(async (db) => {
                for (let index = start; index < Math.min(1201, start + 1000); index += 1) {
                    await db.notes.insert({ text: `n${index}` });
                }
            });
        }
        const route = exportRoute(cell);
        const outPath = join(freshDir(), "out.json");
        const result = await writeDatabaseExport({ fetchJson: route.fetchJson, outPath });
        assert.equal(result.outPath, outPath);
        assert.equal(result.total, 1201);
        const pageQueries = route.paths.slice(1).map((path) => new URL(path, "http://localhost").searchParams);
        assert.deepEqual(pageQueries.map((query) => [query.get("table"), query.get("limit"), query.has("cursor")]), [
            ["notes", "500", false],
            ["notes", "500", true],
            ["notes", "500", true]
        ]);
        const rows: Row[] = JSON.parse(readFileSync(outPath, "utf8")).tables.notes;
        assert.equal(new Set(rows.map((value) => value.id)).size, 1201);
        const keys = rows.map((value) => `${value.createdAt} ${value.id}`);
        assert.deepEqual(keys, [...keys].sort());
    });

    test("removes the temporary file when the schema changes mid-export", async () => {
        const cell = new StateCell({ notes: table({ text: string() }) });
        await cell.transaction((db) => db.notes.insert({ text: "a" }));
        const dir = freshDir();
        const route = exportRoute(cell);
        const fetchJson = async (path: string) => {
            if (path !== "/__nook/db/export") {
                await cell.updateSchema({ notes: table({ text: string(), more: string().optional() }) });
            }
            return route.fetchJson(path);
        };
        await rejectsWith(writeDatabaseExport({ fetchJson, outputDirectory: dir }), "Database schema changed during export.");
        assert.deepEqual(readdirSync(dir), []);
    });

    test("stops on abort and leaves nothing behind", async () => {
        const before = new AbortController();
        before.abort("stop");
        let fetched = 0;
        await rejectsWith(writeDatabaseExport({ fetchJson: async () => (fetched += 1), outputDirectory: freshDir(), signal: before.signal }), "Database export was interrupted.");
        assert.equal(fetched, 0);

        const midway = new AbortController();
        const dir = freshDir();
        const pages = [{ cursor: "next", rows: [storedRow("a", 1)] }, { cursor: null, rows: [storedRow("b", 2)] }];
        let served = 0;
        const fetchJson = async (path: string) => {
            if (path === "/__nook/db/export") {
                return metadata();
            }
            served += 1;
            if (served === 2) {
                midway.abort(new Error("user pressed ctrl-c"));
            }
            return pages[served - 1];
        };
        await rejectsWith(writeDatabaseExport({ fetchJson, outputDirectory: dir, signal: midway.signal }), "user pressed ctrl-c");
        assert.deepEqual(readdirSync(dir), []);
    });

    test("rejects metadata it does not understand", async () => {
        const cases: Array<[unknown, string]> = [
            [null, "Database export metadata is malformed."],
            [metadata({ ordering: "name_asc" }), "Database export metadata is malformed."],
            [metadata({ nookBackup: 2 }), "Database export metadata uses an unsupported format."],
            [metadata({ appId: 1 }), "Database export metadata uses an unsupported format."],
            [metadata({ tables: ["t", 1] }), "Database export metadata uses an unsupported format."],
            [metadata({ consistency: "snapshot" }), "Database export metadata uses an unsupported format."],
            [metadata({ ordering: { rows: "by_id", tables: "name_asc" } }), "Database export metadata uses an unsupported format."],
            [metadata({ tables: ["t", "t"] }), "Database export metadata contains duplicate tables."]
        ];
        for (const [meta, message] of cases) {
            const dir = freshDir();
            await rejectsWith(writeDatabaseExport({ fetchJson: scripted([], meta), outputDirectory: dir }), message);
            assert.deepEqual(readdirSync(dir), [], message);
        }
    });

    test("rejects malformed pages and rows, and removes the temporary file", async () => {
        const sparse: unknown[] = [];
        sparse[1] = 1;
        const accessor = Object.defineProperty(storedRow("a", 1), "computed", { enumerable: true, get: () => 1 });
        let deep: unknown = 1;
        for (let depth = 0; depth < 101; depth += 1) {
            deep = [deep];
        }
        const rowError = (index: number, reason: string) => `Database export page row ${index} is malformed: ${reason}`;
        const cases: Array<[unknown[], string]> = [
            [[null], "Database export page is malformed."],
            [[{ cursor: null, rows: "x" }], "Database export page is malformed."],
            [[{ cursor: "", rows: [storedRow("a", 1)] }], "Database export page has an invalid cursor."],
            [[{ cursor: 5, rows: [storedRow("a", 1)] }], "Database export page has an invalid cursor."],
            [[{ cursor: null, rows: Array.from({ length: 501 }, (_, index) => storedRow(`r${index}`, index)) }], "Database export page exceeds the requested page size."],
            [[{ cursor: "next", rows: [] }], "Database export page returned an empty continuation."],
            [[{ cursor: null, rows: [{ id: "a", createdAt: "x" }] }], rowError(0, "Expected a plain object with string id, createdAt, and updatedAt fields.")],
            [[{ cursor: null, rows: [storedRow("a", 1), { ...storedRow("b", 2), id: 7 }] }], rowError(1, "Expected a plain object with string id, createdAt, and updatedAt fields.")],
            [[{ cursor: null, rows: [storedRow("a", 1, { n: Number.NaN })] }], rowError(0, "Value is not JSON-safe.")],
            [[{ cursor: null, rows: [storedRow("a", 1, { when: new Date(0) })] }], rowError(0, "Value contains a non-plain object.")],
            [[{ cursor: null, rows: [storedRow("a", 1, { list: sparse })] }], rowError(0, "Value contains a sparse or accessor-backed array.")],
            [[{ cursor: null, rows: [accessor] }], rowError(0, "Value contains an accessor property.")],
            [[{ cursor: null, rows: [{ ...storedRow("a", 1), [Symbol("s")]: 1 }] }], rowError(0, "Value contains symbol properties.")],
            [[{ cursor: null, rows: [storedRow("a", 1, { deep })] }], rowError(0, "Value exceeds the maximum JSON nesting depth of 100.")],
            [[{ cursor: null, rows: [storedRow("b", 2), storedRow("a", 1)] }], "Database export rows did not advance for table t."],
            [[{ cursor: null, rows: [storedRow("a", 1), storedRow("a", 1)] }], "Database export rows did not advance for table t."],
            [[{ cursor: "next", rows: [storedRow("b", 2)] }, { cursor: null, rows: [storedRow("a", 2)] }], "Database export rows did not advance for table t."]
        ];
        for (const [pages, message] of cases) {
            const dir = freshDir();
            await rejectsWith(writeDatabaseExport({ fetchJson: scripted(pages), outputDirectory: dir }), message);
            assert.deepEqual(readdirSync(dir), [], message);
        }
    });

    test("removes the temporary file when the stream cannot be created", async () => {
        const dir = freshDir();
        await rejectsWith(writeDatabaseExport({
            createStream: () => {
                throw new Error("disk full");
            },
            fetchJson: scripted([]),
            outputDirectory: dir
        }), "disk full");
        assert.deepEqual(readdirSync(dir), []);
    });

    test("caps a response at 16 MiB", () => {
        assert.equal(DATABASE_EXPORT_RESPONSE_BYTES_MAX, 16 * 1024 * 1024);
    });
});
