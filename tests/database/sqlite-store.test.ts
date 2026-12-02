import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs, { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
    encodeIndexTuple,
    number,
    SQLITE_STORE_FORMAT_VERSION,
    SqliteAppStore,
    string,
    table
} from "../../dist/database/index.js";
import type { Row, StoredGuestSession } from "../../dist/database/index.js";
import { manifestOf, rejectsWith } from "./fixtures.ts";

const repoRoot = path.resolve(fileURLToPath(import.meta.url), "../../..");
const notesSchema = { notes: table({ text: string() }).index("by_text", ["text"]) };

function row(id: string, fields: Record<string, unknown>, second = 0): Row {
    const at = new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
    return { id, createdAt: at, updatedAt: at, ...fields };
}

function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(path.join(tmpdir(), "nook-sqlite-test-"));
    return fn(dir).finally(() => rmSync(dir, { force: true, recursive: true }));
}

describe("SqliteAppStore durability and versioning", () => {
    test("persists rows, indexes, schema, guest sessions and failures across close and reopen", async () => {
        await withTempDir(async (dir) => {
            const guest: StoredGuestSession = {
                expiresAt: "2999-01-01T00:00:00.000Z",
                origin: "https://app.example.com",
                sessionId: "sess-1",
                tokenHash: "tok-hash",
                upgradedTo: "user-1",
                userId: "guest-1"
            };
            const first = new SqliteAppStore(dir);
            await first.activateSchema("app-1", manifestOf(notesSchema, "sha256:v1"));
            const r1 = row("r1", { text: "beta" }, 1);
            const r2 = row("r2", { text: "alpha" }, 2);
            await first.write("app-1", {}, async (tx) => {
                await tx.insert("notes", r1, [
                    { indexName: "by_creation", sortKey: encodeIndexTuple([r1.createdAt, r1.id]) },
                    { indexName: "by_text", sortKey: encodeIndexTuple([String(r1.text), r1.createdAt, r1.id]) }
                ]);
                await tx.insert("notes", r2, [
                    { indexName: "by_creation", sortKey: encodeIndexTuple([r2.createdAt, r2.id]) },
                    { indexName: "by_text", sortKey: encodeIndexTuple([String(r2.text), r2.createdAt, r2.id]) }
                ]);
                await tx.insertGuestSession(guest);
            });
            await first.activateSchema("app-1", manifestOf({ notes: table({ text: number() }) }, "sha256:bad")).catch(() => undefined);
            const usageBefore = await first.resourceUsage("app-1");
            await first.close();

            const reopened = new SqliteAppStore(dir);
            try {
                assert.equal(await reopened.countRows("app-1", "notes"), 2);
                assert.deepEqual(await reopened.resourceUsage("app-1"), usageBefore);
                const byText = await reopened.read("app-1", (tx) =>
                    tx.scanIndex({ appId: "app-1", direction: "asc", indexName: "by_text", limit: 10, tableName: "notes" })
                );
                assert.deepEqual(byText.entries.map((entry) => entry.rowId), ["r2", "r1"]);
                assert.deepEqual(await reopened.read("app-1", (tx) => tx.getGuestSession("sess-1")), guest);
                assert.equal(await reopened.read("app-1", (tx) => tx.resolveUserId("guest-1")), "user-1");
                const report = (await reopened.inspect("app-1")) as {
                    failedIndexes: Array<{ schemaHash: string }>;
                    schemaHash: string;
                };
                assert.equal(report.schemaHash, "sha256:v1");
                assert.equal(report.failedIndexes.length, 1);
                assert.equal(report.failedIndexes[0].schemaHash, "sha256:bad");
            }
            finally {
                await reopened.close();
            }
        });
    });

    test("tags the database with format version 1 and refuses newer or unrecognized versions", async () => {
        await withTempDir(async (dir) => {
            const store = new SqliteAppStore(dir);
            await store.activateSchema("app-v", manifestOf(notesSchema, "sha256:v1"));
            const dbPath = store.databasePath("app-v");
            await store.close();

            const raw = new DatabaseSync(dbPath);
            try {
                const current = raw.prepare("PRAGMA user_version").get() as { user_version: number };
                assert.equal(current.user_version, SQLITE_STORE_FORMAT_VERSION);
                raw.exec(`PRAGMA user_version = ${SQLITE_STORE_FORMAT_VERSION + 1}`);
            }
            finally {
                raw.close();
            }

            const newer = new SqliteAppStore(dir);
            const expectedMessage = `Unsupported SQLite store format version ${SQLITE_STORE_FORMAT_VERSION + 1}; this runtime supports up to version ${SQLITE_STORE_FORMAT_VERSION}.`;
            try {
                await rejectsWith(newer.read("app-v", async () => null), expectedMessage);
                await rejectsWith(newer.write("app-v", {}, async () => null), expectedMessage);
                await rejectsWith(newer.inspect("app-v"), expectedMessage);
                await rejectsWith(newer.countRows("app-v", "notes"), expectedMessage);
                await rejectsWith(newer.listRows("app-v", "notes"), expectedMessage);
                await rejectsWith(newer.resourceUsage("app-v"), expectedMessage);
            }
            finally {
                await newer.close();
            }

            const alien = new SqliteAppStore(dir);
            const alienPath = alien.databasePath("alien");
            mkdirSync(path.dirname(alienPath), { recursive: true });
            const alienDb = new DatabaseSync(alienPath);
            alienDb.exec("CREATE TABLE mystery (id INTEGER PRIMARY KEY)");
            alienDb.close();
            const alienBytes = readFileSync(alienPath);
            try {
                await rejectsWith(
                    alien.read("alien", async () => null),
                    "Unrecognized SQLite database: format version is 0 but tables already exist."
                );
            }
            finally {
                await alien.close();
            }
            assert.deepEqual(readFileSync(alienPath), alienBytes, "a refused file is left byte for byte as it was");
            assert.deepEqual(readdirSync(path.dirname(alienPath)), ["db.sqlite"], "no WAL or shared-memory file was created");
            const check = new DatabaseSync(alienPath);
            try {
                assert.deepEqual({ ...check.prepare("PRAGMA journal_mode").get() }, { journal_mode: "delete" });
            }
            finally {
                check.close();
            }
        });
    });

    test("records which app each database belongs to and refuses a database copied into another app's folder", async () => {
        await withTempDir(async (dir) => {
            const store = new SqliteAppStore(dir);
            await store.activateSchema("app-a", manifestOf(notesSchema, "sha256:v1"));
            await store.activateSchema("app-b", manifestOf(notesSchema, "sha256:v1"));
            const pathA = store.databasePath("app-a");
            const pathB = store.databasePath("app-b");
            await store.close();

            const raw = new DatabaseSync(pathA);
            try {
                // The table and column names are on disk in every app database, so they must not change.
                assert.deepEqual({ ...raw.prepare("SELECT app_id FROM app_state").get() }, { app_id: "app-a" });
                assert.equal(raw.prepare("SELECT name FROM sqlite_master WHERE name = 'sqlite_sequence'").get(), undefined, "no table uses AUTOINCREMENT");
            }
            finally {
                raw.close();
            }

            for (const suffix of ["", "-wal", "-shm"]) {
                rmSync(pathB + suffix, { force: true });
            }
            copyFileSync(pathA, pathB);
            const reopened = new SqliteAppStore(dir);
            try {
                await rejectsWith(reopened.read("app-b", async () => null), `SQLite database ${pathB} belongs to app "app-a", not "app-b".`);
                assert.equal(await reopened.countRows("app-a", "notes"), 0);
            }
            finally {
                await reopened.close();
            }
        });
    });

    test("runs every app database with WAL, full sync and a bounded WAL size", async () => {
        await withTempDir(async (dir) => {
            const store = new SqliteAppStore(dir);
            try {
                await store.activateSchema("app-p", manifestOf(notesSchema, "sha256:v1"));
                // synchronous and journal_size_limit are per connection, so read them from the store's own writer.
                const writer = (store as unknown as { handles: Map<string, { writer: DatabaseSync }> }).handles.get("app-p")!.writer;
                assert.deepEqual({ ...writer.prepare("PRAGMA journal_mode").get() }, { journal_mode: "wal" });
                assert.deepEqual({ ...writer.prepare("PRAGMA synchronous").get() }, { synchronous: 2 });
                assert.deepEqual({ ...writer.prepare("PRAGMA journal_size_limit").get() }, { journal_size_limit: 4 * 1024 * 1024 });
            }
            finally {
                await store.close();
            }
        });
    });

    test("fsyncs the folders that make a new app's database findable, and the data folder after deleting one", async () => {
        await withTempDir(async (dir) => {
            const synced: string[] = [];
            const paths = new Map<number, string>();
            const { fsyncSync, openSync } = fs;
            fs.openSync = ((target: fs.PathLike, ...rest: unknown[]) => {
                const fd = (openSync as (...args: unknown[]) => number)(target, ...rest);
                paths.set(fd, String(target));
                return fd;
            }) as typeof fs.openSync;
            fs.fsyncSync = (fd: number) => {
                synced.push(paths.get(fd) ?? "");
                fsyncSync(fd);
            };
            syncBuiltinESMExports();
            const store = new SqliteAppStore(dir);
            try {
                await store.activateSchema("app-s", manifestOf(notesSchema, "sha256:v1"));
                const appDatabaseDir = path.dirname(store.databasePath("app-s"));
                assert.deepEqual(synced, [appDatabaseDir, path.resolve(dir)]);
                synced.length = 0;
                await store.deleteAppDatabase("app-s");
                assert.deepEqual(synced, [path.resolve(dir)]);
            }
            finally {
                fs.fsyncSync = fsyncSync;
                fs.openSync = openSync;
                syncBuiltinESMExports();
                await store.close();
            }
        });
    });

    test("deletes an app whose database is corrupt or from a newer version", async () => {
        await withTempDir(async (dir) => {
            const store = new SqliteAppStore(dir);
            try {
                const garbage = store.databasePath("garbage");
                mkdirSync(path.dirname(garbage), { recursive: true });
                writeFileSync(garbage, Buffer.alloc(8192, 7));
                await rejectsWith(store.read("garbage", async () => null), "file is not a database");
                assert.equal(await store.deleteAppDatabase("garbage"), 0);
                assert.equal(existsSync(path.dirname(garbage)), false);

                await store.activateSchema("newer", manifestOf(notesSchema, "sha256:v1"));
                await store.close();
                const raw = new DatabaseSync(store.databasePath("newer"));
                raw.exec(`PRAGMA user_version = ${SQLITE_STORE_FORMAT_VERSION + 1}`);
                raw.close();
                assert.equal(await store.deleteAppDatabase("newer"), 0);
                assert.equal(existsSync(path.dirname(store.databasePath("newer"))), false);
            }
            finally {
                await store.close();
            }
        });
    });

    test("survives SIGKILL mid-stream with every acknowledged write intact and no half-applied transaction", async () => {
        await withTempDir(async (dir) => {
            const childScript = `
                import { encodeIndexTuple, number, SqliteAppStore, string, table } from ${JSON.stringify(path.join(repoRoot, "dist/database/index.js"))};
                import { serializeSchema } from ${JSON.stringify(path.join(repoRoot, "dist/database/schema.js"))};
                const store = new SqliteAppStore(${JSON.stringify(dir)});
                const schema = serializeSchema({
                    pairs: table({ txId: number(), side: string() }).index("by_tx", ["txId"])
                });
                await store.activateSchema("crash-app", {
                    apiVersion: 1,
                    indexCodecVersion: 1,
                    schema,
                    schemaHash: "sha256:crash"
                });
                const pause = () => new Promise((resolve) => setTimeout(resolve, 2));
                for (let txId = 1; txId <= 1000; txId += 1) {
                    const at = new Date(Date.UTC(2026, 0, 1, 0, 0, txId)).toISOString();
                    const rowA = { id: "a-" + txId, createdAt: at, updatedAt: at, txId, side: "a" };
                    const rowB = { id: "b-" + txId, createdAt: at, updatedAt: at, txId, side: "b" };
                    await store.write("crash-app", {}, async (tx) => {
                        await tx.insert("pairs", rowA, [
                            { indexName: "by_creation", sortKey: encodeIndexTuple([rowA.createdAt, rowA.id]) },
                            { indexName: "by_tx", sortKey: encodeIndexTuple([txId, rowA.createdAt, rowA.id]) }
                        ]);
                        await pause();
                        await tx.insert("pairs", rowB, [
                            { indexName: "by_creation", sortKey: encodeIndexTuple([rowB.createdAt, rowB.id]) },
                            { indexName: "by_tx", sortKey: encodeIndexTuple([txId, rowB.createdAt, rowB.id]) }
                        ]);
                    });
                    process.stdout.write("ACK " + txId + "\\n");
                }
            `;

            const child = spawn(process.execPath, ["--input-type=module", "-e", childScript], {
                stdio: ["ignore", "pipe", "pipe"]
            });
            let stderr = "";
            child.stderr.on("data", (chunk: Buffer) => {
                stderr += chunk.toString("utf8");
            });

            const acknowledged: number[] = [];
            let buffer = "";
            let killed = false;
            await new Promise<void>((resolve, reject) => {
                child.on("error", reject);
                child.stdout.on("data", (chunk: Buffer) => {
                    buffer += chunk.toString("utf8");
                    let newline = buffer.indexOf("\n");
                    while (newline !== -1) {
                        const line = buffer.slice(0, newline).trim();
                        buffer = buffer.slice(newline + 1);
                        if (line.startsWith("ACK ")) {
                            acknowledged.push(Number(line.slice(4)));
                            if (!killed && acknowledged.length >= 15) {
                                killed = true;
                                child.kill("SIGKILL");
                            }
                        }
                        newline = buffer.indexOf("\n");
                    }
                });
                child.on("exit", (code, signal) => {
                    if (!killed) {
                        reject(new Error(`Child exited before SIGKILL (code=${String(code)}, signal=${String(signal)}): ${stderr}`));
                        return;
                    }
                    assert.equal(signal, "SIGKILL");
                    resolve();
                });
            });

            const lastAck = acknowledged.at(-1) ?? 0;
            assert.ok(lastAck >= 15, `expected at least 15 acknowledged writes, got ${lastAck}`);

            const reopened = new SqliteAppStore(dir);
            try {
                const rows = await reopened.listRows("crash-app", "pairs");
                const byTx = new Map<number, Set<string>>();
                for (const record of rows) {
                    const txId = Number(record.txId);
                    const sides = byTx.get(txId) ?? new Set<string>();
                    sides.add(String(record.side));
                    byTx.set(txId, sides);
                }
                for (let txId = 1; txId <= lastAck; txId += 1) {
                    assert.deepEqual(
                        Array.from(byTx.get(txId) ?? []).sort(),
                        ["a", "b"],
                        `acknowledged tx ${txId} must have both rows`
                    );
                }
                for (const [txId, sides] of byTx) {
                    assert.deepEqual(
                        Array.from(sides).sort(),
                        ["a", "b"],
                        `tx ${txId} must not be half-applied`
                    );
                }
                assert.equal(rows.length, byTx.size * 2);
                assert.ok(byTx.size >= lastAck && byTx.size <= lastAck + 1);
                const scanned = await reopened.read("crash-app", (tx) =>
                    tx.scanIndex({ appId: "crash-app", direction: "asc", indexName: "by_tx", limit: 1000, tableName: "pairs" })
                );
                assert.equal(scanned.entries.length, rows.length);
                assert.deepEqual(await reopened.resourceUsage("crash-app"), {
                    stateBytes: Buffer.byteLength(JSON.stringify(rows)),
                    stateRows: rows.length
                });
            }
            finally {
                await reopened.close();
            }
        });
    });

    test("concurrent long-held async reads see isolated snapshots while writes commit", async () => {
        await withTempDir(async (dir) => {
            const store = new SqliteAppStore(dir);
            try {
                await store.activateSchema("snap", manifestOf(notesSchema, "sha256:v1"));
                await store.write("snap", {}, (tx) => tx.insert("notes", row("n1", { text: "v0" }), []));

                let releaseRead1!: () => void;
                let releaseRead2!: () => void;
                let read1Entered!: () => void;
                let read2Entered!: () => void;
                const read1Started = new Promise<void>((resolve) => { read1Entered = resolve; });
                const read2Started = new Promise<void>((resolve) => { read2Entered = resolve; });
                const gate1 = new Promise<void>((resolve) => { releaseRead1 = resolve; });
                const gate2 = new Promise<void>((resolve) => { releaseRead2 = resolve; });

                const read1 = store.read("snap", async (tx) => {
                    read1Entered();
                    await gate1;
                    return {
                        row: await tx.get("notes", "n1"),
                        version: await tx.readVersion?.()
                    };
                });
                await read1Started;

                await store.write("snap", {}, (tx) => tx.update("notes", "n1", row("n1", { text: "v1" }), null));

                const read2 = store.read("snap", async (tx) => {
                    read2Entered();
                    await gate2;
                    return {
                        row: await tx.get("notes", "n1"),
                        version: await tx.readVersion?.()
                    };
                });
                await read2Started;

                await store.write("snap", {}, (tx) => tx.update("notes", "n1", row("n1", { text: "v2" }), null));

                releaseRead1();
                releaseRead2();
                const [r1, r2] = await Promise.all([read1, read2]);
                assert.equal(r1.row?.text, "v0");
                assert.equal(r2.row?.text, "v1");
                assert.notEqual(r1.version, r2.version);
                assert.equal((await store.read("snap", (tx) => tx.get("notes", "n1")))?.text, "v2");
            }
            finally {
                await store.close();
            }
        });
    });

    test("keeps app database files isolated under dataDir even for path-like app ids", async () => {
        await withTempDir(async (dir) => {
            const store = new SqliteAppStore(dir);
            try {
                const tricky = "../escape/deploy:1";
                const dbPath = store.databasePath(tricky);
                assert.ok(dbPath.startsWith(`${path.resolve(dir)}${path.sep}`));
                assert.equal(existsSync(dbPath), false);
                assert.equal(await store.countRows(tricky, "notes"), 0);
                assert.equal(existsSync(dbPath), false, "read-only checks do not create files");
                await store.activateSchema(tricky, manifestOf(notesSchema, "sha256:v1"));
                assert.equal(existsSync(dbPath), true);
                assert.equal(await store.deleteAppDatabase(tricky), 0);
                assert.equal(existsSync(dbPath), false);
            }
            finally {
                await store.close();
            }
        });
    });
});

describe("SqliteAppStore reads", () => {
    test("hold at most maxReaders connections at once and queue the rest", async () => {
        await withTempDir(async (dir) => {
            const store = new SqliteAppStore(dir, { maxReaders: 2 });
            try {
                await store.activateSchema("cap", manifestOf(notesSchema, "sha256:v1"));
                let active = 0;
                let peak = 0;
                let release!: () => void;
                const gate = new Promise<void>((resolve) => { release = resolve; });
                const reads = Array.from({ length: 6 }, () => store.read("cap", async (tx) => {
                    active += 1;
                    peak = Math.max(peak, active);
                    await tx.get("notes", "x");
                    await gate;
                    active -= 1;
                    return tx.readVersion?.();
                }));
                const counted = store.countRows("cap", "notes");
                await new Promise((resolve) => setTimeout(resolve, 20));
                assert.equal(active, 2);
                release();
                assert.equal((await Promise.all(reads)).length, 6);
                assert.equal(await counted, 0);
                assert.equal(peak, 2);
            }
            finally {
                await store.close();
            }
        });
    });

    test("a read waiting for a connection sees an empty app once the app is deleted", async () => {
        await withTempDir(async (dir) => {
            const store = new SqliteAppStore(dir, { maxReaders: 1 });
            try {
                await store.activateSchema("gone", manifestOf(notesSchema, "sha256:v1"));
                await store.write("gone", {}, (tx) => tx.insert("notes", row("n1", { text: "a" }), []));
                let release!: () => void;
                const gate = new Promise<void>((resolve) => { release = resolve; });
                const holding = store.read("gone", async (tx) => {
                    await gate;
                    return tx.schemaHash?.();
                });
                const waiting = store.read("gone", (tx) => tx.get("notes", "n1"));
                await new Promise((resolve) => setTimeout(resolve, 10));
                assert.equal(await store.deleteAppDatabase("gone"), 1);
                assert.equal(await waiting, null);
                release();
                assert.equal(await holding, "sha256:v1");
            }
            finally {
                await store.close();
            }
        });
    });

    test("end a read that outlives readTimeoutMs and reject what it does afterwards", async () => {
        await withTempDir(async (dir) => {
            const store = new SqliteAppStore(dir, { readTimeoutMs: 100 });
            try {
                await store.activateSchema("slow", manifestOf(notesSchema, "sha256:v1"));
                let leaked!: { get(table: string, id: string): Promise<unknown> };
                const stuck = store.read("slow", async (tx) => {
                    leaked = tx;
                    await new Promise((resolve) => setTimeout(resolve, 2000));
                    return "finished";
                });
                await rejectsWith(stuck, "Database read timed out after 100 ms.");
                await rejectsWith(leaked.get("notes", "x") as Promise<unknown>, "Transaction is closed.");
                await store.write("slow", {}, (tx) => tx.insert("notes", row("n1", { text: "a" }), []));
                assert.equal(await store.countRows("slow", "notes"), 1);
            }
            finally {
                await store.close();
            }
        });
    });

    test("cut the WAL back once a long read ends", async () => {
        await withTempDir(async (dir) => {
            const store = new SqliteAppStore(dir);
            try {
                await store.activateSchema("wal", manifestOf(notesSchema, "sha256:v1"));
                let release!: () => void;
                const gate = new Promise<void>((resolve) => { release = resolve; });
                const held = store.read("wal", async (tx) => {
                    await tx.get("notes", "x");
                    await gate;
                });
                const wal = `${store.databasePath("wal")}-wal`;
                const text = "x".repeat(2000);
                for (let index = 0; index < 5000 && statSync(wal).size < 6 * 1024 * 1024; index += 1) {
                    await store.write("wal", {}, (tx) => tx.insert("notes", row(`r${index}`, { text }), []));
                }
                assert.ok(statSync(wal).size >= 6 * 1024 * 1024, "the held read let the WAL grow");
                release();
                await held;
                for (let index = 0; index < 5; index += 1) {
                    await store.write("wal", {}, (tx) => tx.insert("notes", row(`after${index}`, { text }), []));
                }
                assert.ok(statSync(wal).size <= 4 * 1024 * 1024 + 64 * 1024, `WAL is ${statSync(wal).size} bytes after the read ended`);
            }
            finally {
                await store.close();
            }
        });
    });
});
