import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CausalExecutionOwner } from "../../dist/_core/causal-execution.js";
import {
    AuthRevisionExhaustedError, emitLocalQueryTerminalError, executeOwnedWithCurrentAuthRevision, executeWithCurrentAuthRevision,
    type CurrentAuthRevisionOwner
} from "../../dist/cli/auth-revision.js";

/** An auth source whose revision can move while a query runs. */
function authSource() {
    const state = { auth: "alice", revision: 1 };
    return {
        state,
        snapshot: () => ({ auth: state.auth, revision: state.revision }),
        change(auth: string) {
            state.auth = auth;
            state.revision += 1;
        }
    };
}

describe("executeWithCurrentAuthRevision", () => {
    test("commits the result when the revision did not move", async () => {
        const source = authSource();
        const commits: unknown[] = [];
        let snapshots = 0;
        const outcome = await executeWithCurrentAuthRevision({
            beforeSnapshot: () => { snapshots += 1; },
            commit: (result, revision) => commits.push([result, revision]),
            execute: async (auth) => `rows for ${auth}`,
            snapshot: source.snapshot
        });
        assert.deepEqual(outcome, { result: "rows for alice", revision: 1 });
        assert.deepEqual(commits, [["rows for alice", 1]]);
        assert.equal(snapshots, 1);
    });

    test("reruns with the new auth when it changed during execution", async () => {
        const source = authSource();
        const seen: string[] = [];
        const budget = { attempts: 0 };
        const outcome = await executeWithCurrentAuthRevision({
            authChangeBudget: budget,
            execute: async (auth) => {
                seen.push(auth);
                if (seen.length === 1) source.change("bob");
                return auth;
            },
            snapshot: source.snapshot
        });
        assert.deepEqual(outcome, { result: "bob", revision: 2 });
        assert.deepEqual(seen, ["alice", "bob"]);
        assert.equal(budget.attempts, 0);
    });

    test("gives up after maxAttempts changes and reports the exhaustion", async () => {
        const source = authSource();
        const errors: unknown[] = [];
        let runs = 0;
        const run = executeWithCurrentAuthRevision({
            execute: async () => {
                runs += 1;
                source.change(`user${runs}`);
                return runs;
            },
            onError: (error, revision) => errors.push([error, revision]),
            snapshot: source.snapshot
        });
        await assert.rejects(run, (error: Error) => {
            assert.equal(error instanceof AuthRevisionExhaustedError, true);
            assert.equal(error.name, "AuthRevisionExhaustedError");
            assert.equal(error.message, "Authentication changed repeatedly during query execution.");
            return true;
        });
        assert.equal(runs, 3);
        assert.equal(errors.length, 1);
        assert.equal((errors[0] as [unknown, number])[1], 4);
    });

    test("a shared budget carries attempts across calls", async () => {
        const source = authSource();
        let runs = 0;
        await assert.rejects(executeWithCurrentAuthRevision({
            authChangeBudget: { attempts: 3 },
            execute: async () => { runs += 1; },
            snapshot: source.snapshot
        }), AuthRevisionExhaustedError);
        assert.equal(runs, 0);
        await assert.rejects(executeWithCurrentAuthRevision({
            maxAttempts: 1,
            execute: async () => { runs += 1; source.change("x"); },
            snapshot: source.snapshot
        }), AuthRevisionExhaustedError);
        assert.equal(runs, 1);
    });

    test("an error at a stable revision is reported and rethrown; one at a moved revision is retried", async () => {
        const source = authSource();
        const reported: unknown[] = [];
        const failure = new Error("query failed");
        await assert.rejects(executeWithCurrentAuthRevision({
            execute: async () => { throw failure; },
            onError: (error, revision) => reported.push([error, revision]),
            snapshot: source.snapshot
        }), failure);
        assert.deepEqual(reported, [[failure, 1]]);
        let runs = 0;
        const outcome = await executeWithCurrentAuthRevision({
            execute: async (auth) => {
                runs += 1;
                if (runs === 1) {
                    source.change("carol");
                    throw new Error("stale auth");
                }
                return auth;
            },
            snapshot: source.snapshot
        });
        assert.deepEqual(outcome, { result: "carol", revision: 2 });
    });

    test("a superseded execution returns or throws without committing or reporting", async () => {
        const source = authSource();
        const effects: string[] = [];
        const superseded = {
            commit: () => effects.push("commit"),
            isCurrent: () => false,
            onError: () => effects.push("error"),
            snapshot: source.snapshot
        };
        assert.deepEqual(await executeWithCurrentAuthRevision({ ...superseded, execute: async () => "late" }), { result: "late", revision: 1 });
        await assert.rejects(executeWithCurrentAuthRevision({ ...superseded, execute: async () => { throw new Error("late"); } }), { message: "late" });
        await assert.rejects(executeWithCurrentAuthRevision({ ...superseded, maxAttempts: 0, execute: async () => "never" }), AuthRevisionExhaustedError);
        assert.deepEqual(effects, []);
    });
});

describe("emitLocalQueryTerminalError", () => {
    test("removes the subscription and sends query.error, plus an error reply when there is a request id", () => {
        const sent: unknown[] = [];
        let removed = 0;
        const base = { isCurrent: () => true, name: "todos", remove: () => { removed += 1; }, send: (message: Record<string, unknown>) => sent.push(message), subscriptionId: "sub_1" };
        emitLocalQueryTerminalError({ ...base, error: new Error("boom") });
        emitLocalQueryTerminalError({ ...base, error: "plain", requestId: 0 });
        assert.equal(removed, 2);
        assert.deepEqual(sent, [
            { error: "boom", name: "todos", op: "query.error", subscriptionId: "sub_1" },
            { error: "plain", name: "todos", op: "query.error", subscriptionId: "sub_1" },
            { error: "plain", id: 0, ok: false, op: "error" }
        ]);
    });

    test("does nothing for a subscription that is no longer current", () => {
        const sent: unknown[] = [];
        let removed = 0;
        emitLocalQueryTerminalError({ error: new Error("boom"), isCurrent: () => false, name: "todos", remove: () => { removed += 1; }, requestId: 1, send: (message) => sent.push(message), subscriptionId: "sub_1" });
        assert.equal(removed, 0);
        assert.deepEqual(sent, []);
    });
});

describe("executeOwnedWithCurrentAuthRevision", () => {
    const newOwner = (): CurrentAuthRevisionOwner => new CausalExecutionOwner();

    test("executes, commits and records the delivered revision", async () => {
        const source = authSource();
        const owner = newOwner();
        const commits: unknown[] = [];
        const status = await executeOwnedWithCurrentAuthRevision({
            commit: (result, revision) => commits.push([result, revision]),
            execute: async (auth) => `rows for ${auth}`,
            owner,
            snapshot: source.snapshot
        });
        assert.equal(status, "executed");
        assert.deepEqual(commits, [["rows for alice", 1]]);
        assert.equal(owner.lastDeliveredAuthRevision, 1);
    });

    test("ensureCurrentAuthRevision skips work already delivered for this revision", async () => {
        const source = authSource();
        const owner = newOwner();
        let runs = 0;
        const args = { ensureCurrentAuthRevision: true, execute: async () => { runs += 1; }, owner, snapshot: source.snapshot };
        assert.equal(await executeOwnedWithCurrentAuthRevision(args), "executed");
        assert.equal(await executeOwnedWithCurrentAuthRevision(args), "skipped");
        source.change("bob");
        assert.equal(await executeOwnedWithCurrentAuthRevision(args), "executed");
        assert.equal(runs, 2);
    });

    test("an execution error is reported once and still counts as executed", async () => {
        const source = authSource();
        const reported: unknown[] = [];
        const failure = new Error("query failed");
        const status = await executeOwnedWithCurrentAuthRevision({
            execute: async () => { throw failure; },
            onError: (error, revision) => reported.push([error, revision]),
            owner: newOwner(),
            snapshot: source.snapshot
        });
        assert.equal(status, "executed");
        assert.deepEqual(reported, [[failure, 1]]);
    });

    test("a cancelled owner runs nothing", async () => {
        const owner = newOwner();
        owner.cancel();
        let runs = 0;
        const status = await executeOwnedWithCurrentAuthRevision({
            execute: async () => { runs += 1; },
            owner,
            snapshot: authSource().snapshot
        });
        assert.equal(status, "executed");
        assert.equal(runs, 0);
    });
});
