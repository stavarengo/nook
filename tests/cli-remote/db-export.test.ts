// `nook db export`: paging through `/__nook/db/export` on an app stand-in
// and the backup file it writes.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { API, APP_URL, authorization, json, requestLines, runNook, setAppBinding, workDir, writeSignInFile, type Route } from "./harness.ts";
import type { RecordedRequest } from "../helpers/fetch.ts";

const metadata = {
    consistency: "per_page",
    appId: "app_1",
    nookBackup: 1,
    ordering: { rows: "by_creation_asc", tables: "name_asc" },
    schemaHash: "sh_1",
    tables: ["todos", "notes"]
};
const first = { createdAt: "2026-01-01T00:00:00.000Z", id: "a", title: "One", updatedAt: "2026-01-01T00:00:00.000Z" };
const second = { createdAt: "2026-01-02T00:00:00.000Z", done: true, id: "b", updatedAt: "2026-01-03T00:00:00.000Z" };

/** The app's export route: metadata without a query, otherwise one page per table and cursor. */
function exportRoute(pages: Record<string, unknown>, meta: unknown = metadata): Route {
    return (request: RecordedRequest) => {
        if (!request.url.search) {
            return Response.json(meta);
        }
        const params = request.url.searchParams;
        const key = `${params.get("table")}:${params.get("cursor") ?? ""}`;
        return key in pages ? Response.json(pages[key]) : Response.json({ error: `no page ${key}` }, { status: 500 });
    };
}
const pages = {
    "notes:": { cursor: null, rows: [] },
    "todos:": { cursor: "c1", rows: [first] },
    "todos:c1": { cursor: null, rows: [second] }
};
const lookup = json({ appId: "app_1", url: APP_URL });

beforeEach(() => {
    setAppBinding("app_1");
    writeSignInFile({ [API]: "tok_dev" });
});

test("db export pages through every table and writes the backup atomically as 0600", async () => {
    const out = join(workDir, "backup.json");
    const run = await runNook(["db", "export", "app_1", "--api", API, "--out", "backup.json"], {
        [`GET ${API}/v1/apps/app_1`]: lookup,
        [`GET ${APP_URL}/__nook/db/export`]: exportRoute(pages)
    });
    assert.equal(run.exitCode, 0, run.stderr);
    assert.deepEqual(requestLines(run.requests), [
        `GET ${API}/v1/apps/app_1`,
        `GET ${APP_URL}/__nook/db/export`,
        `GET ${APP_URL}/__nook/db/export?limit=500&schemaHash=sh_1&table=notes`,
        `GET ${APP_URL}/__nook/db/export?limit=500&schemaHash=sh_1&table=todos`,
        `GET ${APP_URL}/__nook/db/export?limit=500&schemaHash=sh_1&table=todos&cursor=c1`
    ]);
    for (const request of run.requests.slice(1)) {
        assert.equal(authorization(request), "Bearer tok_dev");
    }
    assert.equal(run.stdout, `Exported 2 rows across 2 tables to ${out}\n  notes: 0\n  todos: 2\n`);

    const text = readFileSync(out, "utf8");
    const exportedAt = JSON.parse(text).exportedAt;
    assert.ok(!Number.isNaN(Date.parse(exportedAt)));
    assert.equal(text, [
        "{",
        "  \"nookBackup\": 1,",
        "  \"appId\": \"app_1\",",
        `  "exportedAt": "${exportedAt}",`,
        "  \"schemaHash\": \"sh_1\",",
        "  \"ordering\": {\"tables\": \"name_asc\", \"rows\": \"by_creation_asc\"},",
        "  \"consistency\": \"per_page\",",
        "  \"tables\": {",
        "    \"notes\": [],",
        "    \"todos\": [",
        "      {\"createdAt\":\"2026-01-01T00:00:00.000Z\",\"id\":\"a\",\"title\":\"One\",\"updatedAt\":\"2026-01-01T00:00:00.000Z\"},",
        "      {\"createdAt\":\"2026-01-02T00:00:00.000Z\",\"done\":true,\"id\":\"b\",\"updatedAt\":\"2026-01-03T00:00:00.000Z\"}",
        "    ]",
        "  }",
        "}",
        ""
    ].join("\n"));
    assert.equal(statSync(out).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(workDir).filter((name) => name.endsWith(".tmp")), []);
});

test("without --out the backup is named after the app and the export time in the cwd", async () => {
    const before = new Set(readdirSync(workDir));
    const run = await runNook(["db", "export", "app_1", "--api", API], {
        [`GET ${API}/v1/apps/app_1`]: lookup,
        [`GET ${APP_URL}/__nook/db/export`]: exportRoute({ "notes:": { cursor: null, rows: [] }, "todos:": { cursor: null, rows: [first] } })
    });
    assert.equal(run.exitCode, 0, run.stderr);
    const created = readdirSync(workDir).filter((name) => !before.has(name));
    assert.equal(created.length, 1);
    assert.match(created[0], /^nook-backup-app_1-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/);
    assert.equal(run.stdout, `Exported 1 row across 2 tables to ${join(workDir, created[0])}\n  notes: 0\n  todos: 1\n`);
});

test("a failed page leaves the existing --out file untouched and removes the temp file", async () => {
    const out = join(workDir, "keep.json");
    writeFileSync(out, "previous backup\n");
    const run = await runNook(["db", "export", "app_1", "--api", API, "--out", out], {
        [`GET ${API}/v1/apps/app_1`]: lookup,
        [`GET ${APP_URL}/__nook/db/export`]: exportRoute({ "notes:": { cursor: null, rows: [] } })
    });
    assert.equal(run.exitCode, 1);
    assert.equal(run.stderr, `Reading /__nook/db/export?limit=500&schemaHash=sh_1&table=todos from ${APP_URL} failed with HTTP 500: no page todos: Use --api ${API} for commands on this host.\n`);
    assert.equal(readFileSync(out, "utf8"), "previous backup\n");
    assert.deepEqual(readdirSync(workDir).filter((name) => name.endsWith(".tmp")), []);
});

test("malformed export responses are refused", async () => {
    const cases: [Route, string][] = [
        [exportRoute(pages, { ...metadata, nookBackup: 2 }), "Database export metadata uses an unsupported format.\n"],
        [exportRoute(pages, { ...metadata, tables: ["todos", "todos"] }), "Database export metadata contains duplicate tables.\n"],
        [exportRoute({ "notes:": { cursor: null, rows: [{ id: "a" }] } }), "Database export page row 0 is malformed: Expected a plain object with string id, createdAt, and updatedAt fields.\n"],
        [exportRoute({ "notes:": { cursor: "c1", rows: [] } }), "Database export page returned an empty continuation.\n"],
        [exportRoute({ "notes:": { cursor: null, rows: [second, first] } }), "Database export rows did not advance for table notes.\n"]
    ];
    for (const [route, stderr] of cases) {
        const out = join(workDir, "never.json");
        const run = await runNook(["db", "export", "app_1", "--api", API, "--out", out], {
            [`GET ${API}/v1/apps/app_1`]: lookup,
            [`GET ${APP_URL}/__nook/db/export`]: route
        });
        assert.equal(run.exitCode, 1, stderr);
        assert.equal(run.stderr, stderr);
        assert.ok(!existsSync(out));
    }
});

test("db export with no target reads the local dev server", async () => {
    const local = "http://localhost:4123";
    const out = join(workDir, "local.json");
    const run = await runNook(["db", "export", "--port", "4123", "--out", out], {
        [`GET ${local}/__nook/db/export`]: exportRoute({ "notes:": { cursor: null, rows: [] }, "todos:": { cursor: null, rows: [] } })
    });
    assert.equal(run.exitCode, 0, run.stderr);
    assert.ok(run.requests.every((request) => request.url.origin === local && authorization(request) === null));
    assert.equal(run.stdout, `Exported 0 rows across 2 tables to ${out}\n  notes: 0\n  todos: 0\n`);
    assert.match(readFileSync(out, "utf8"), /"tables": \{\n {4}"notes": \[\],\n {4}"todos": \[\]\n {2}\}\n\}\n$/);
});
