import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { DestructiveSchemaChangeError, encodeIndexTuple, MemoryAppStore, number, SqliteAppStore, string, table } from "../../dist/database/index.js";
import type { AppChangeTransaction, AppReadTransaction, AppStore, AppWriteTransaction, DatabaseMetrics, IndexScanRequest, Row, StoredGuestSession, WriteDatabase } from "../../dist/database/index.js";
import { StateCell } from "../../dist/runtime.js";
import { manifestOf, rejectsWith, tasksSchema } from "./fixtures.ts";

const counters = { counters: table({ n: number() }) };
const notes = { notes: table({ text: string() }) };

function row(id: string, fields: Record<string, unknown>, second = 0): Row {
    const at = new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
    return { id, createdAt: at, updatedAt: at, ...fields };
}
const creationEntry = (value: Row) => [{ indexName: "by_creation", sortKey: encodeIndexTuple([value.createdAt, value.id]) }];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type StoreFixture = {
    cleanup: () => Promise<void>;
    store: AppStore;
};
type StoreFactory = () => Promise<StoreFixture>;

export function describeAppStoreConformance(name: string, createFixture: StoreFactory): void {
    async function withStore(fn: (store: AppStore) => Promise<void>): Promise<void> {
        const fixture = await createFixture();
        try {
            await fn(fixture.store);
        }
        finally {
            await fixture.cleanup();
        }
    }

    async function withActivated(
        fn: (store: AppStore) => Promise<void>,
        schema: Parameters<typeof manifestOf>[0] = counters,
        hash?: string
    ): Promise<void> {
        await withStore(async (store) => {
            await store.activateSchema("d", manifestOf(schema, hash));
            await fn(store);
        });
    }

    describe(`${name}: write transactions`, () => {
        test("commit all changes or none", async () => {
            await withActivated(async (store) => {
                await rejectsWith(store.write("d", {}, async (tx) => {
                    await tx.insert("counters", row("a", { n: 1 }), []);
                    throw new Error("abort");
                }), "abort");
                assert.equal(await store.countRows("d", "counters"), 0);
                await store.write("d", {}, (tx) => tx.insert("counters", row("a", { n: 1 }), []));
                assert.equal(await store.countRows("d", "counters"), 1);
            });
        });

        test("run one at a time per app, so no update is lost", async () => {
            await withActivated(async (store) => {
                await store.write("d", {}, (tx) => tx.insert("counters", row("c", { n: 0 }), []));
                const bump = () => store.write("d", {}, async (tx) => {
                    const current = await tx.get("counters", "c");
                    assert.ok(current);
                    await sleep(2);
                    await tx.update("counters", "c", { ...current, n: Number(current.n) + 1 }, null);
                    return current.n;
                });
                assert.deepEqual(await Promise.all([bump(), bump(), bump()]), [0, 1, 2]);
                assert.equal((await store.read("d", (tx) => tx.get("counters", "c")))?.n, 3);
            });
        });

        test("a failed write does not stall the queue", async () => {
            await withActivated(async (store) => {
                const failing = store.write("d", {}, async () => {
                    throw new Error("first fails");
                });
                const next = store.write("d", {}, (tx) => tx.insert("counters", row("a", { n: 1 }), []));
                await rejectsWith(failing, "first fails");
                await next;
                assert.equal(await store.countRows("d", "counters"), 1);
            });
        });

        test("writes to different apps do not wait on each other", async () => {
            await withStore(async (store) => {
                let release!: () => void;
                const held = store.write("one", {}, () => new Promise<void>((resolve) => {
                    release = resolve;
                }));
                assert.equal(await store.write("two", {}, async () => "done"), "done");
                release();
                await held;
            });
        });

        test("a read keeps its snapshot while a write commits", async () => {
            await withActivated(async (store) => {
                await store.write("d", {}, (tx) => tx.insert("counters", row("c", { n: 1 }), []));
                let release!: () => void;
                const gate = new Promise<void>((resolve) => {
                    release = resolve;
                });
                const reading = store.read("d", async (tx) => {
                    const before = await tx.get("counters", "c");
                    const versionBefore = await tx.readVersion?.();
                    await gate;
                    return { after: await tx.get("counters", "c"), before, versionAfter: await tx.readVersion?.(), versionBefore };
                });
                const deferredRead = store.read("d", async (tx) => {
                    await gate;
                    return tx.get("counters", "c");
                });
                await store.write("d", {}, async (tx) => {
                    const current = await tx.get("counters", "c");
                    assert.ok(current);
                    await tx.update("counters", "c", { ...current, n: 99 }, null);
                });
                release();
                const [snapshot, deferred] = await Promise.all([reading, deferredRead]);
                assert.equal(snapshot.before?.n, 1);
                assert.equal(snapshot.after?.n, 1);
                assert.equal(snapshot.versionAfter, snapshot.versionBefore);
                assert.equal(deferred?.n, 1);
                assert.equal((await store.read("d", (tx) => tx.get("counters", "c")))?.n, 99);
            });
        });

        test("time out before and after the handler", async () => {
            await withActivated(async (store) => {
                let ran = false;
                await rejectsWith(store.write("d", { timeoutMs: 0 }, async () => {
                    ran = true;
                }), "Database transaction timed out.");
                assert.equal(ran, false);
                await rejectsWith(store.write("d", { timeoutMs: 5 }, async (tx) => {
                    await tx.insert("counters", row("slow", { n: 1 }), []);
                    await sleep(15);
                }), "Database transaction timed out.");
                assert.equal(await store.countRows("d", "counters"), 0);
            });
        });

        test("enforce state row and byte quotas before commit", async () => {
            await withActivated(async (store) => {
                await rejectsWith(store.write("d", { stateRowsLimit: 1 }, async (tx) => {
                    await tx.insert("counters", row("a", { n: 1 }), []);
                    await tx.insert("counters", row("b", { n: 2 }), []);
                }), "State row limit exceeded (1).");
                await rejectsWith(store.write("d", { stateBytesLimit: 10 }, (tx) => tx.insert("counters", row("a", { n: 1 }), [])), "State byte limit exceeded (10).");
                assert.equal(await store.countRows("d", "counters"), 0);
                await store.write("d", { stateRowsLimit: 1, stateBytesLimit: 1000 }, (tx) => tx.insert("counters", row("a", { n: 1 }), []));
                assert.equal(await store.countRows("d", "counters"), 1);
            });
        });

        test("track state size as the JSON of every stored row", async () => {
            await withActivated(async (store) => {
                const usageMatchesRows = async () => {
                    const rows = await store.listRows("d", "notes");
                    assert.deepEqual(await store.resourceUsage("d"), { stateBytes: Buffer.byteLength(JSON.stringify(rows)), stateRows: rows.length });
                };
                assert.deepEqual(await store.resourceUsage("d"), { stateBytes: 2, stateRows: 0 });
                await store.write("d", {}, async (tx) => {
                    await tx.insert("notes", row("a", { text: "é" }), []);
                    await tx.insert("notes", row("b", { text: "bb" }), []);
                });
                await usageMatchesRows();
                await store.write("d", {}, (tx) => tx.update("notes", "a", row("a", { text: "a much longer text" }), null));
                await usageMatchesRows();
                await store.write("d", {}, (tx) => tx.delete("notes", "b"));
                await usageMatchesRows();
                await store.write("d", {}, async () => {
                    throw new Error("rollback");
                }).catch(() => undefined);
                await usageMatchesRows();
            }, notes);
        });

        test("reject duplicate ids and mismatched updates", async () => {
            await withActivated(async (store) => {
                await store.write("d", {}, (tx) => tx.insert("counters", row("a", { n: 1 }), []));
                await rejectsWith(store.write("d", {}, (tx) => tx.insert("counters", row("a", { n: 2 }), [])), "Duplicate row ID a.");
                await rejectsWith(store.write("d", {}, (tx) => tx.update("counters", "a", row("b", { n: 2 }), null)), "Row ID mismatch: expected a, received b.");
                assert.equal(await store.write("d", {}, (tx) => tx.update("counters", "missing", row("missing", { n: 1 }), null)), null);
                assert.equal(await store.write("d", {}, (tx) => tx.delete("counters", "missing")), false);
            });
        });

        test("return copies, never live rows", async () => {
            await withActivated(async (store) => {
                const inserted = await store.write("d", {}, (tx) => tx.insert("counters", row("a", { n: 1 }), []));
                inserted.n = 5;
                const fetched = await store.read("d", (tx) => tx.get("counters", "a"));
                assert.ok(fetched);
                fetched.n = 6;
                assert.equal((await store.read("d", (tx) => tx.get("counters", "a")))?.n, 1);
            });
        });
    });

    describe(`${name}: transaction lifetime`, () => {
        const closed = "Transaction is closed.";

        test("a write transaction rejects every call once its write has committed or rolled back", async () => {
            await withActivated(async (store) => {
                let committed!: AppWriteTransaction;
                await store.write("d", {}, async (tx) => {
                    committed = tx;
                    await tx.insert("counters", row("a", { n: 1 }), []);
                });
                let rolledBack!: AppWriteTransaction;
                await rejectsWith(store.write("d", {}, async (tx) => {
                    rolledBack = tx;
                    throw new Error("abort");
                }), "abort");
                for (const tx of [committed, rolledBack]) {
                    await rejectsWith(tx.insert("counters", row("late", { n: 2 }), []), closed);
                    await rejectsWith(tx.update("counters", "a", row("a", { n: 9 }), null), closed);
                    await rejectsWith(tx.delete("counters", "a"), closed);
                    await rejectsWith(tx.get("counters", "a"), closed);
                    await rejectsWith(tx.readVersion!(), closed);
                    await rejectsWith(tx.schemaHash!(), closed);
                }
                assert.deepEqual((await store.listRows("d", "counters")).map((value) => [value.id, value.n]), [["a", 1]]);
                assert.equal((await store.resourceUsage("d")).stateRows, 1);
            });
        });

        test("a leaked write transaction cannot join another caller's write", async () => {
            await withActivated(async (store) => {
                let leaked!: AppWriteTransaction;
                await store.write("d", {}, async (tx) => {
                    leaked = tx;
                });
                let stray: Promise<unknown> | undefined;
                await rejectsWith(store.write("d", {}, async (tx) => {
                    await tx.insert("counters", row("other", { n: 1 }), []);
                    stray = leaked.insert("counters", row("stray", { n: 1 }), []);
                    await stray.catch(() => undefined);
                    throw new Error("other caller aborts");
                }), "other caller aborts");
                await rejectsWith(stray!, closed);
                await store.write("d", {}, (tx) => tx.insert("counters", row("after", { n: 1 }), []));
                assert.deepEqual((await store.listRows("d", "counters")).map((value) => value.id), ["after"]);
                assert.equal((await store.resourceUsage("d")).stateRows, 1);
            });
        });

        test("a read transaction rejects every call once its read has ended, with or without data", async () => {
            await withActivated(async (store) => {
                for (const appId of ["d", "never-activated"]) {
                    let leaked!: AppReadTransaction;
                    await store.read(appId, async (tx) => {
                        leaked = tx;
                    });
                    await rejectsWith(leaked.get("counters", "a"), closed);
                    await rejectsWith(leaked.getGuestSession("s"), closed);
                    await rejectsWith(leaked.resolveUserId("u"), closed);
                    await rejectsWith(leaked.readVersion!(), closed);
                    await rejectsWith(leaked.schemaHash!(), closed);
                    await rejectsWith(leaked.countIndex({ appId, indexName: "by_creation", limit: 1, tableName: "counters" }), closed);
                    await rejectsWith(leaked.scanIndex({ appId, direction: "asc", indexName: "by_creation", limit: 1, tableName: "counters" }), closed);
                }
            });
        });

        test("the session rejects app calls made after the handler returned, so counted rows match stored rows", async () => {
            await withStore(async (store) => {
                const late = "A database call ran after its transaction ended. Await every database call before the handler returns.";
                const cell = new StateCell(notes, { store });
                const outcomes: Array<Promise<unknown>> = [];
                let kept!: WriteDatabase;
                for (const hops of [0, 1, 2, 5]) {
                    await cell.transaction(async (db) => {
                        kept = db;
                        let chain: Promise<unknown> = db.notes.insert({ text: `first-${hops}` });
                        for (let hop = 0; hop < hops; hop += 1) {
                            chain = chain.then(() => undefined);
                        }
                        outcomes.push(chain.then(() => db.notes.insert({ text: `chained-${hops}` })).then(() => "stored", (error: Error) => error.message));
                        outcomes.push(new Promise((resolve) => setTimeout(resolve, 0)).then(() => db.notes.insert({ text: "timer" })).then(() => "stored", (error: Error) => error.message));
                    });
                }
                const settled = await Promise.all(outcomes);
                assert.ok(settled.every((outcome) => outcome === "stored" || outcome === late), JSON.stringify(settled));
                assert.ok(settled.includes(late));
                await rejectsWith(kept.notes.insert({ text: "kept" }), late);
                const stored = await store.listRows("local", "notes");
                assert.equal((await store.resourceUsage("local")).stateRows, stored.length);
                assert.equal(stored.some((value) => value.text === "timer" || value.text === "kept"), false);
            });
        });
    });

    describe(`${name}: index scans`, () => {
        async function withFiveRows(fn: (store: AppStore, rows: Row[]) => Promise<void>): Promise<void> {
            await withActivated(async (store) => {
                const rows = [1, 2, 3, 4, 5].map((second) => row(`r${second}`, { text: "x" }, second));
                await store.write("d", {}, async (tx) => {
                    for (const value of [rows[3], rows[0], rows[4], rows[2], rows[1]]) {
                        await tx.insert("notes", value, creationEntry(value));
                    }
                });
                await fn(store, rows);
            }, notes);
        }
        const key = (value: Row) => creationEntry(value)[0].sortKey;

        test("walk an index with bounds, a cursor position, a direction and a limit", async () => {
            await withFiveRows(async (store, rows) => {
                const ids = (request: Partial<IndexScanRequest>) =>
                    store.read("d", async (tx) => (await tx.scanIndex({ appId: "d", direction: "asc", indexName: "by_creation", limit: 10, tableName: "notes", ...request })).entries.map((entry) => entry.rowId));
                assert.deepEqual(await ids({}), ["r1", "r2", "r3", "r4", "r5"]);
                assert.deepEqual(await ids({ direction: "desc" }), ["r5", "r4", "r3", "r2", "r1"]);
                assert.deepEqual(await ids({ limit: 2 }), ["r1", "r2"]);
                assert.deepEqual(await ids({ limit: 0 }), []);
                assert.deepEqual(await ids({ limit: -3 }), []);
                assert.deepEqual(await ids({ after: key(rows[1]) }), ["r3", "r4", "r5"]);
                assert.deepEqual(await ids({ before: key(rows[3]), direction: "desc" }), ["r3", "r2", "r1"]);
                assert.deepEqual(await ids({ lower: key(rows[1]), upper: key(rows[3]) }), ["r2", "r3"]);
                assert.deepEqual(await ids({ lower: key(rows[1]), after: key(rows[2]) }), ["r4", "r5"]);
            });
        });

        test("order raw sort keys bytewise as unsigned bytes", async () => {
            await withActivated(async (store) => {
                const keys: Array<[string, Uint8Array]> = [
                    ["k_ff", Uint8Array.from([0x01, 0xff])],
                    ["k_00", Uint8Array.from([0x01, 0x00])],
                    ["k_short", Uint8Array.from([0x01])],
                    ["k_80", Uint8Array.from([0x01, 0x80])],
                    ["k_7f", Uint8Array.from([0x01, 0x7f])]
                ];
                await store.write("d", {}, async (tx) => {
                    for (const [id, sortKey] of keys) {
                        await tx.insert("notes", row(id, { text: id }), [{ indexName: "by_creation", sortKey }]);
                    }
                });
                const asc = await store.read("d", (tx) => tx.scanIndex({ appId: "d", direction: "asc", indexName: "by_creation", limit: 10, tableName: "notes" }));
                assert.deepEqual(asc.entries.map((entry) => entry.rowId), ["k_short", "k_00", "k_7f", "k_80", "k_ff"]);
                const desc = await store.read("d", (tx) => tx.scanIndex({ appId: "d", direction: "desc", indexName: "by_creation", limit: 10, tableName: "notes" }));
                assert.deepEqual(desc.entries.map((entry) => entry.rowId), ["k_ff", "k_80", "k_7f", "k_00", "k_short"]);
            }, notes);
        });

        test("report rows and bytes read", async () => {
            await withFiveRows(async (store) => {
                const result = await store.read("d", (tx) => tx.scanIndex({ appId: "d", direction: "asc", indexName: "by_creation", limit: 2, tableName: "notes" }));
                assert.equal(result.metrics.rowsRead, 2);
                assert.equal(result.metrics.bytesRead, result.entries.reduce((total, entry) => total + Buffer.byteLength(JSON.stringify(entry.row)), 0));
            });
        });

        test("count a range up to a limit", async () => {
            await withFiveRows(async (store, rows) => {
                const count = (lower: Uint8Array | null, upper: Uint8Array | null, limit: number) =>
                    store.read("d", (tx) => tx.countIndex({ appId: "d", indexName: "by_creation", limit, lower, tableName: "notes", upper }));
                assert.equal(await count(null, null, 100), 5);
                assert.equal(await count(key(rows[1]), key(rows[4]), 100), 3);
                assert.equal(await count(null, null, 2), 2);
                assert.equal(await count(null, null, 0), 0);
            });
        });

        test("refuse an index that was never built", async () => {
            await withStore(async (store) => {
                await rejectsWith(store.read("d", (tx) => tx.scanIndex({ appId: "d", direction: "asc", indexName: "by_creation", limit: 1, tableName: "notes" })), "Index notes.by_creation is not ready.");
                await rejectsWith(store.read("d", (tx) => tx.countIndex({ appId: "d", indexName: "by_x", limit: 1, tableName: "notes" })), "Index notes.by_x is not ready.");
            });
        });

        test("deleting a row removes it from every index", async () => {
            await withFiveRows(async (store) => {
                await store.write("d", {}, (tx) => tx.delete("notes", "r3"));
                const left = await store.read("d", (tx) => tx.scanIndex({ appId: "d", direction: "asc", indexName: "by_creation", limit: 10, tableName: "notes" }));
                assert.deepEqual(left.entries.map((entry) => entry.rowId), ["r1", "r2", "r4", "r5"]);
            });
        });

        test("updating index entries repositions the row in the index", async () => {
            await withFiveRows(async (store, rows) => {
                const moved = row("r2", { text: "moved" }, 9);
                await store.write("d", {}, (tx) => tx.update("notes", "r2", moved, creationEntry(moved)));
                const scanned = await store.read("d", (tx) => tx.scanIndex({ appId: "d", direction: "asc", indexName: "by_creation", limit: 10, tableName: "notes" }));
                assert.deepEqual(scanned.entries.map((entry) => entry.rowId), ["r1", "r3", "r4", "r5", "r2"]);
                assert.equal(rows.length, 5);
            });
        });
    });

    describe(`${name}: guest sessions`, () => {
        const future = "2999-01-01T00:00:00.000Z";
        const guest = (overrides: Partial<StoredGuestSession> = {}): StoredGuestSession =>
            ({ expiresAt: future, origin: "http://localhost", sessionId: "s1", tokenHash: "h", userId: "guest-1", ...overrides });

        test("store, copy and resolve sessions", async () => {
            await withStore(async (store) => {
                await store.write("d", {}, (tx) => tx.insertGuestSession(guest()));
                const fetched = await store.read("d", (tx) => tx.getGuestSession("s1"));
                assert.deepEqual(fetched, guest());
                assert.equal(await store.read("d", (tx) => tx.getGuestSession("missing")), null);
                assert.equal(await store.read("d", (tx) => tx.resolveUserId("guest-1")), "guest-1");
                await store.write("d", {}, (tx) => tx.updateGuestSession(guest({ upgradedTo: "account-1" })));
                assert.equal(await store.read("d", (tx) => tx.resolveUserId("guest-1")), "account-1");
                assert.equal(await store.read("d", (tx) => tx.resolveUserId("someone")), "someone");
            });
        });

        test("reject duplicates and identity changes", async () => {
            await withStore(async (store) => {
                await store.write("d", {}, (tx) => tx.insertGuestSession(guest()));
                await rejectsWith(store.write("d", {}, (tx) => tx.insertGuestSession(guest())), "Guest session already exists.");
                await rejectsWith(store.write("d", {}, (tx) => tx.insertGuestSession(guest({ sessionId: "s2" }))), "Guest session already exists.");
                await rejectsWith(store.write("d", {}, (tx) => tx.updateGuestSession(guest({ sessionId: "nope" }))), "Guest session does not exist.");
                await rejectsWith(store.write("d", {}, (tx) => tx.updateGuestSession(guest({ userId: "guest-9" }))), "Guest session identity or upgrade cannot change.");
                await store.write("d", {}, (tx) => tx.updateGuestSession(guest({ upgradedTo: "account-1" })));
                await rejectsWith(store.write("d", {}, (tx) => tx.updateGuestSession(guest({ upgradedTo: "account-2" }))), "Guest session identity or upgrade cannot change.");
                await rejectsWith(store.write("d", {}, (tx) => tx.updateGuestSession(guest())), "Guest session identity or upgrade cannot change.");
            });
        });

        test("drop expired guests on admission but keep upgraded ones", async () => {
            await withStore(async (store) => {
                const past = "2000-01-01T00:00:00.000Z";
                await store.write("d", {}, async (tx) => {
                    await tx.insertGuestSession(guest({ expiresAt: past }));
                    await tx.insertGuestSession(guest({ expiresAt: past, sessionId: "s2", upgradedTo: "account-2", userId: "guest-2" }));
                });
                assert.equal(await store.read("d", (tx) => tx.getGuestSession("s1")), null);
                assert.equal(await store.read("d", (tx) => tx.resolveUserId("guest-2")), "account-2");
                await store.write("d", {}, (tx) => tx.insertGuestSession(guest({ sessionId: "s3" })));
                assert.equal((await store.read("d", (tx) => tx.getGuestSession("s3")))?.userId, "guest-1", "the expired guest's user id is free again");
            });
        });
    });

    describe(`${name}: schema activation`, () => {
        test("moves rows of upgraded guests to their account", async () => {
            await withStore(async (store) => {
                const cell = new StateCell(tasksSchema(), { store });
                await cell.transaction((db) => db.tasks.insert({ title: "a", priority: 1, owner: "guest-1" }));
                await cell.store.write("local", {}, (tx) => tx.insertGuestSession({ expiresAt: "2999-01-01T00:00:00.000Z", origin: "o", sessionId: "s", tokenHash: "h", upgradedTo: "account-1", userId: "guest-1" }));
                await cell.updateSchema(tasksSchema());
                const rows = await cell.read((db) => db.tasks.withIndex("by_owner", (q) => q.eq("owner", "account-1")).collect());
                assert.equal(rows.length, 1);
            });
        });

        test("a failed activation keeps the old schema and records index failures", async () => {
            await withActivated(async (store) => {
                await store.write("d", {}, (tx) => tx.insert("notes", row("a", { text: "x" }), []));
                const required = { notes: table({ text: string(), extra: string() }) };
                await rejectsWith(store.activateSchema("d", manifestOf(required, "sha256:b")), "Missing value for notes.extra");
                await rejectsWith(store.activateSchema("d", manifestOf({ notes: table({ text: number() }) }, "sha256:c")), "Expected notes.text to be a number.");
                const report = (await store.inspect("d")) as { failedIndexes: Array<Record<string, unknown>>; schemaHash: string };
                assert.equal(report.schemaHash, "sha256:a");
                assert.deepEqual(report.failedIndexes.map(({ updatedAt, ...rest }) => (assert.equal(typeof updatedAt, "string"), rest)), [
                    { error: "Missing value for notes.extra", name: "by_creation", schemaHash: "sha256:b", state: "failed", table: "notes" },
                    { error: "Expected notes.text to be a number.", name: "by_creation", schemaHash: "sha256:c", state: "failed", table: "notes" }
                ]);
                await store.activateSchema("d", manifestOf({ notes: table({ text: string(), extra: string().default("") }) }, "sha256:d"));
                assert.deepEqual(((await store.inspect("d")) as { failedIndexes: unknown[] }).failedIndexes, []);
            }, notes, "sha256:a");
        });

        test("keeps the latest 100 index failures", async () => {
            await withActivated(async (store) => {
                await store.write("d", {}, (tx) => tx.insert("notes", row("a", { text: "x" }), []));
                for (let index = 0; index < 101; index += 1) {
                    await store.activateSchema("d", manifestOf({ notes: table({ text: number() }) }, `sha256:${index}`)).catch(() => undefined);
                }
                const failures = ((await store.inspect("d")) as { failedIndexes: Array<{ schemaHash: string }> }).failedIndexes;
                assert.equal(failures.length, 100);
                assert.equal(failures[0].schemaHash, "sha256:1");
            }, notes);
        });

        test("rebuilds indexes so existing rows are queryable through a new index", async () => {
            await withStore(async (store) => {
                const cell = new StateCell({ notes: table({ text: string() }) }, { store });
                await cell.transaction(async (db) => {
                    await db.notes.insert({ text: "b" });
                    await db.notes.insert({ text: "a" });
                });
                await cell.updateSchema({ notes: table({ text: string() }).index("by_text", ["text"]) });
                const rows = await cell.read((db) => db.notes.withIndex("by_text").collect());
                assert.deepEqual(rows.map((value) => value.text), ["a", "b"]);
            });
        });

        test("refuses omitted populated tables unless confirmed, then drops them", async () => {
            await withStore(async (store) => {
                const both = { keep: table({ a: string() }), drop: table({ a: string() }), empty: table({ a: string() }) };
                const onlyKeep = { keep: table({ a: string() }) };
                await store.activateSchema("d", manifestOf(both, "sha256:1"));
                await store.write("d", {}, async (tx) => {
                    await tx.insert("keep", row("k1", { a: "k" }), []);
                    await tx.insert("drop", row("d1", { a: "x" }), []);
                    await tx.insert("drop", row("d2", { a: "y" }), []);
                });
                await assert.rejects(store.activateSchema("d", manifestOf(onlyKeep, "sha256:2")), DestructiveSchemaChangeError);
                assert.equal(await store.countRows("d", "drop"), 2);
                const before = await store.resourceUsage("d");
                await store.activateSchema("d", manifestOf(onlyKeep, "sha256:2"), [{ table: "drop", rowCount: 2 }]);
                assert.equal(await store.countRows("d", "drop"), 0);
                assert.equal(await store.countRows("d", "keep"), 1);
                assert.equal((await store.resourceUsage("d")).stateRows, before.stateRows - 2);
            });
        });
    });

    describe(`${name}: inspection and deploy lifecycle`, () => {
        test("inspect reports the manifest, indexes and metrics", async () => {
            await withStore(async (store) => {
                assert.deepEqual(await store.inspect("d"), { apiVersion: null, indexCodecVersion: null, indexes: [], failedIndexes: [], metrics: [], schemaHash: null });
                await store.activateSchema("d", manifestOf({ b: table({ x: string() }).index("by_x", ["x"]), a: table({ x: string() }) }));
                await store.write("d", {}, (tx) => tx.insert("b", row("r", { x: "1" }), []));
                const report = (await store.inspect("d")) as Record<string, unknown>;
                assert.equal(report.apiVersion, 1);
                assert.equal(report.indexCodecVersion, 1);
                assert.equal(report.schemaHash, "sha256:test");
                assert.deepEqual(report.indexes, [
                    { name: "by_creation", table: "a", error: null, rowCount: 0, state: "ready" },
                    { name: "by_creation", table: "b", error: null, rowCount: 1, state: "ready" },
                    { name: "by_x", table: "b", error: null, rowCount: 1, state: "ready" }
                ]);
            });
        });

        test("recordMetrics keeps the latest 100 entries", async () => {
            await withStore(async (store) => {
                const metric = (index: number): DatabaseMetrics => ({ bytesRead: index, cursor: false, directGets: 0, durationMs: 0, fullScan: false, index: null, operation: "read", rowsRead: 0, rowsReturned: 0, scanCalls: 0, writes: 0 });
                for (let index = 0; index < 105; index += 1) {
                    await store.recordMetrics?.("d", metric(index));
                }
                const metrics = ((await store.inspect("d")) as { metrics: DatabaseMetrics[] }).metrics;
                assert.equal(metrics.length, 100);
                assert.equal(metrics[0].bytesRead, 5);
            });
        });

        test("listRows honours a limit and countRows counts", async () => {
            await withActivated(async (store) => {
                await store.write("d", {}, async (tx) => {
                    for (const id of ["a", "b", "c"]) {
                        await tx.insert("counters", row(id, { n: 1 }), []);
                    }
                });
                assert.equal((await store.listRows("d", "counters", 2)).length, 2);
                assert.equal((await store.listRows("d", "counters")).length, 3);
                assert.equal(await store.countRows("d", "counters"), 3);
                assert.deepEqual(await store.listRows("d", "missing"), []);
            });
        });

        test("deleteAppDatabase removes rows and returns the deleted count", async () => {
            await withActivated(async (store) => {
                await store.write("d", {}, async (tx) => {
                    await tx.insert("counters", row("a", { n: 1 }), []);
                    await tx.insert("counters", row("b", { n: 2 }), []);
                });
                assert.equal(await store.deleteAppDatabase("d"), 2);
                assert.equal(await store.countRows("d", "counters"), 0);
                assert.deepEqual(await store.resourceUsage("d"), { stateBytes: 2, stateRows: 0 });
                assert.equal(await store.deleteAppDatabase("never-existed"), 0);
            });
        });
    });
}

describeAppStoreConformance("MemoryAppStore", async () => ({
    cleanup: async () => undefined,
    store: new MemoryAppStore()
}));

describeAppStoreConformance("SqliteAppStore", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nook-sqlite-conformance-"));
    const store = new SqliteAppStore(dir);
    return {
        cleanup: async () => {
            await store.close();
            rmSync(dir, { force: true, recursive: true });
        },
        store
    };
});

async function activatedMemory(schema: Parameters<typeof manifestOf>[0] = counters, hash?: string): Promise<MemoryAppStore> {
    const store = new MemoryAppStore();
    await store.activateSchema("d", manifestOf(schema, hash));
    return store;
}
async function versions(store: MemoryAppStore, after = 0): Promise<AppChangeTransaction[]> {
    return (await store.readChanges("d", after, { limit: 128 })).transactions;
}

describe("MemoryAppStore: change feed", () => {
    test("starts empty, then records schema activation as a reset", async () => {
        const store = new MemoryAppStore();
        assert.deepEqual(await store.readChanges("d", 0), { headVersion: 0, oldestVersion: 1, transactions: [], hasMore: false, resetRequired: false });
        await store.activateSchema("d", manifestOf(counters));
        assert.deepEqual(await store.readChanges("d", 0), {
            headVersion: 1,
            oldestVersion: 1,
            transactions: [{ version: 1, kind: "reset", reason: "schema" }],
            hasMore: false,
            resetRequired: false
        });
    });

    test("records each committed write as one version with first-before and last-after per row", async () => {
        const store = await activatedMemory();
        const a = row("a", { n: 1 });
        await store.write("d", {}, (tx) => tx.insert("counters", a, []));
        await store.write("d", {}, async (tx) => {
            await tx.update("counters", "a", { ...a, n: 2 }, null);
            await tx.update("counters", "a", { ...a, n: 3 }, null);
            await tx.insert("counters", row("b", { n: 9 }), []);
            await tx.delete("counters", "b");
        });
        await store.write("d", {}, async () => "no changes");
        await store.write("d", {}, (tx) => tx.delete("counters", "a"));
        assert.deepEqual(await versions(store, 1), [
            { version: 2, kind: "rows", changes: [{ table: "counters", id: "a", before: null, after: a }] },
            {
                version: 3,
                kind: "rows",
                changes: [
                    { table: "counters", id: "a", before: a, after: { ...a, n: 3 } },
                    { table: "counters", id: "b", before: null, after: null }
                ]
            },
            { version: 4, kind: "rows", changes: [{ table: "counters", id: "a", before: { ...a, n: 3 }, after: null }] }
        ]);
    });

    test("a rolled-back write leaves no version", async () => {
        const store = await activatedMemory();
        await store.write("d", {}, async (tx) => {
            await tx.insert("counters", row("a", { n: 1 }), []);
            throw new Error("rollback");
        }).catch(() => undefined);
        assert.equal((await store.readChanges("d", 0)).headVersion, 1);
    });

    test("pages through versions and flags versions it cannot serve", async () => {
        const store = await activatedMemory();
        for (const id of ["a", "b", "c"]) {
            await store.write("d", {}, (tx) => tx.insert("counters", row(id, { n: 1 }), []));
        }
        const firstPage = await store.readChanges("d", 0, { limit: 2 });
        assert.deepEqual(firstPage.transactions.map((transaction) => transaction.version), [1, 2]);
        assert.equal(firstPage.hasMore, true);
        const lastPage = await store.readChanges("d", 2, { limit: 2 });
        assert.deepEqual(lastPage.transactions.map((transaction) => transaction.version), [3, 4]);
        assert.equal(lastPage.hasMore, false);
        assert.deepEqual(await store.readChanges("d", 4), { headVersion: 4, oldestVersion: 1, transactions: [], hasMore: false, resetRequired: false });
        assert.deepEqual(await store.readChanges("d", 5), { headVersion: 4, oldestVersion: 1, transactions: [], hasMore: false, resetRequired: true });
        await rejectsWith(store.readChanges("d", -1), "A database change version must be a nonnegative safe integer.");
        await rejectsWith(store.readChanges("d", 0, { limit: 129 }), "A database change page must contain between 1 and 128 transactions.");
    });

    test("returns copies of journal entries", async () => {
        const store = await activatedMemory();
        await store.write("d", {}, (tx) => tx.insert("counters", row("a", { n: 1 }), []));
        const [first] = await versions(store, 1);
        assert.equal(first.kind, "rows");
        if (first.kind === "rows") {
            first.changes.length = 0;
        }
        const [again] = await versions(store, 1);
        assert.equal(again.kind === "rows" ? again.changes.length : -1, 1);
    });

    test("turns a transaction with more than 256 changes into an overflow reset", async () => {
        const store = await activatedMemory();
        const insertMany = (prefix: string, count: number) => store.write("d", {}, async (tx) => {
            for (let index = 0; index < count; index += 1) {
                await tx.insert("counters", row(`${prefix}${index}`, { n: index }), []);
            }
        });
        await insertMany("a", 256);
        await insertMany("b", 257);
        const [full, overflow] = await versions(store, 1);
        assert.equal(full.kind === "rows" ? full.changes.length : -1, 256);
        assert.deepEqual(overflow, { version: 3, kind: "reset", reason: "overflow" });
        assert.equal(await store.countRows("d", "counters"), 513, "the overflow only affects the journal");
    });

    test("turns a transaction over 64 KiB of changes into an overflow reset", async () => {
        const store = await activatedMemory(notes);
        await store.write("d", {}, async (tx) => {
            await tx.insert("notes", row("a", { text: "x".repeat(40_000) }), []);
            await tx.insert("notes", row("b", { text: "y".repeat(40_000) }), []);
        });
        assert.deepEqual(await versions(store, 1), [{ version: 2, kind: "reset", reason: "overflow" }]);
    });

    test("keeps at most 256 transactions", async () => {
        const store = await activatedMemory();
        for (let index = 0; index < 257; index += 1) {
            await store.write("d", {}, (tx) => tx.insert("counters", row(`r${index}`, { n: index }), []));
        }
        const page = await store.readChanges("d", 0);
        assert.equal(page.headVersion, 258);
        assert.equal(page.oldestVersion, 3);
        assert.equal(page.resetRequired, true);
        assert.deepEqual(page.transactions, []);
        const resumable = await store.readChanges("d", 2, { limit: 1 });
        assert.equal(resumable.resetRequired, false);
        assert.equal(resumable.transactions[0].version, 3);
    });

    test("keeps at most 2 MiB of transactions", async () => {
        const store = await activatedMemory(notes);
        for (let index = 0; index < 40; index += 1) {
            await store.write("d", {}, (tx) => tx.insert("notes", row(`r${index}`, { text: "z".repeat(60_000) }), []));
        }
        const { headVersion, oldestVersion } = await store.readChanges("d", 0);
        assert.equal(headVersion, 41);
        assert.ok(oldestVersion > 2, "the oldest row transactions were dropped");
        const retained = await versions(store, oldestVersion - 1);
        assert.equal(retained.length, headVersion - oldestVersion + 1);
        const sizes = retained.map((transaction) => Buffer.byteLength(JSON.stringify(transaction)));
        const total = sizes.reduce((sum, size) => sum + size, 0);
        assert.ok(total <= 2 * 1024 * 1024, `${total} retained bytes fit the bound`);
        assert.ok(total + Math.min(...sizes) > 2 * 1024 * 1024, "one more transaction would not fit, so nothing extra was dropped");
    });

    test("records guest upgrades as identity resets", async () => {
        const store = await activatedMemory();
        const guest: StoredGuestSession = { expiresAt: "2999-01-01T00:00:00.000Z", origin: "http://localhost", sessionId: "s1", tokenHash: "h", userId: "guest-1" };
        await store.write("d", {}, (tx) => tx.insertGuestSession(guest));
        await store.write("d", {}, (tx) => tx.updateGuestSession({ ...guest, upgradedTo: "account-1" }));
        await store.write("d", {}, (tx) => tx.insertGuestSession({ ...guest, sessionId: "s2", userId: "guest-2", upgradedTo: "account-2" }));
        assert.deepEqual(await versions(store, 1), [
            { version: 2, kind: "reset", reason: "identity" },
            { version: 3, kind: "reset", reason: "identity" }
        ]);
    });

    test("deleting an app's database leaves a delete reset above every old version", async () => {
        const store = await activatedMemory();
        await store.write("d", {}, async (tx) => {
            await tx.insert("counters", row("a", { n: 1 }), []);
            await tx.insert("counters", row("b", { n: 1 }), []);
        });
        assert.equal(await store.deleteAppDatabase("d"), 2);
        assert.deepEqual(await store.readChanges("d", 2), {
            headVersion: 3,
            oldestVersion: 3,
            transactions: [{ version: 3, kind: "reset", reason: "delete" }],
            hasMore: false,
            resetRequired: false
        });
        assert.equal(await store.countRows("d", "counters"), 0);
        assert.equal((await store.readChanges("fresh", 0)).headVersion, 3, "a new app's database starts above deleted versions");
        assert.equal(await store.deleteAppDatabase("never-existed"), 0);
    });
});
