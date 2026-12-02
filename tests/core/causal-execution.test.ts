import assert from "node:assert/strict";
import { test } from "node:test";
import { CausalExecutionOwner, type CausalExecutionContext } from "../../dist/_core/index.js";

function deferred<T = void>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
}

const settle = () => new Promise<void>((done) => setImmediate(done));

test("a single request runs once and completes", async () => {
    const owner = new CausalExecutionOwner<string>();
    assert.equal(owner.lastDeliveredAuthRevision, null);
    assert.equal(owner.active, false);
    assert.equal(owner.dirty, false);
    let runs = 0;
    const outcome = owner.request(async (context) => {
        runs += 1;
        assert.equal(context.capture(), 1);
        assert.equal(context.isCurrent(), true);
        return "a";
    });
    assert.equal(owner.active, true);
    assert.deepEqual(await outcome, { result: "a", status: "completed" });
    await settle();
    assert.equal(runs, 1);
    assert.equal(owner.active, false);
    assert.equal(owner.dirty, false);
});

test("a request that arrives before the snapshot folds into the running execution", async () => {
    const owner = new CausalExecutionOwner<string>();
    const gate = deferred();
    const calls: string[] = [];
    const first = owner.request(async (context) => {
        calls.push("first");
        await gate.promise;
        context.capture();
        return "first";
    });
    const second = owner.request(async () => {
        calls.push("second");
        return "second";
    });
    assert.equal(owner.dirty, true);
    gate.resolve();
    assert.deepEqual(await first, { result: "first", status: "completed" });
    assert.deepEqual(await second, { result: "first", status: "completed" });
    await settle();
    assert.deepEqual(calls, ["first"]);
    assert.equal(owner.dirty, false);
});

test("requests after the snapshot coalesce into one follow-up with the newest runner", async () => {
    const owner = new CausalExecutionOwner<string>();
    const gate = deferred();
    const captured = deferred();
    const calls: string[] = [];
    const runner = (name: string) => async (context: CausalExecutionContext) => {
        calls.push(name);
        context.capture();
        if (name === "first") {
            captured.resolve();
            await gate.promise;
        }
        return name;
    };
    const first = owner.request(runner("first"));
    await captured.promise;
    const second = owner.request(runner("second"));
    const third = owner.request(runner("third"));
    assert.equal(owner.dirty, true);
    gate.resolve();
    const outcomes = await Promise.all([first, second, third]);
    // The first execution went stale when later requests arrived, so no caller sees its result.
    assert.deepEqual(outcomes, [
        { result: "third", status: "completed" },
        { result: "third", status: "completed" },
        { result: "third", status: "completed" }
    ]);
    assert.deepEqual(calls, ["first", "third"]);
});

test("isCurrent turns false once a later request supersedes the snapshot", async () => {
    const owner = new CausalExecutionOwner<boolean>();
    const gate = deferred();
    const captured = deferred();
    const seen: boolean[] = [];
    const first = owner.request(async (context) => {
        context.capture();
        captured.resolve();
        await gate.promise;
        seen.push(context.isCurrent());
        return false;
    });
    await captured.promise;
    const second = owner.request(async (context) => {
        context.capture();
        seen.push(context.isCurrent());
        return true;
    });
    gate.resolve();
    assert.deepEqual(await first, { result: true, status: "completed" });
    assert.deepEqual(await second, { result: true, status: "completed" });
    assert.deepEqual(seen, [false, true]);
});

test("a runner that throws settles as failed and never rejects the request", async () => {
    const owner = new CausalExecutionOwner<string>();
    const error = new Error("boom");
    assert.deepEqual(await owner.request(async () => { throw error; }), { error, status: "failed" });
    assert.deepEqual(await owner.request(async () => "next"), { result: "next", status: "completed" });
});

test("cancel settles every waiter as cancelled and refuses later work", async () => {
    const owner = new CausalExecutionOwner<string>();
    const gate = deferred();
    const started = deferred();
    let runs = 0;
    const running = owner.request(async (context) => {
        runs += 1;
        context.capture();
        started.resolve();
        await gate.promise;
        return "late";
    });
    await started.promise;
    const queued = owner.request(async () => { runs += 1; return "queued"; });
    owner.cancel();
    assert.deepEqual(await running, { status: "cancelled" });
    assert.deepEqual(await queued, { status: "cancelled" });
    assert.equal(owner.dirty, false);
    assert.deepEqual(await owner.request(async () => { runs += 1; return "after"; }), { status: "cancelled" });
    const generation = owner.invalidate();
    assert.equal(owner.invalidate(), generation);
    gate.resolve();
    await settle();
    assert.equal(runs, 1);
});

test("invalidate without waiters only advances the generation", () => {
    const owner = new CausalExecutionOwner();
    assert.equal(owner.invalidate(), 1);
    assert.equal(owner.invalidate(), 2);
    assert.equal(owner.dirty, false);
    assert.equal(owner.active, false);
});

test("invalidate cancels only waiters that opted out of carrying over", async () => {
    const owner = new CausalExecutionOwner<string>();
    const gate = deferred();
    const started = deferred();
    const calls: string[] = [];
    const initial = async (context: CausalExecutionContext) => {
        calls.push("initial");
        context.capture();
        started.resolve();
        await gate.promise;
        return `initial ${calls.length}`;
    };
    const keep = owner.request(initial);
    await started.promise;
    const drop = owner.request(async () => { calls.push("drop"); return "drop"; }, { carryOnInvalidate: false });
    const generation = owner.invalidate();
    assert.equal(generation, 3);
    assert.deepEqual(await drop, { status: "cancelled" });
    // The in-flight runner is reserved for the invalidation and waits for admission.
    assert.equal(owner.dirty, true);
    gate.resolve();
    await settle();
    assert.deepEqual(calls, ["initial"]);
    const admitted = owner.request(async () => { calls.push("replacement"); return "replacement"; }, { invalidationGeneration: generation });
    assert.deepEqual(await admitted, { result: "initial 2", status: "completed" });
    assert.deepEqual(await keep, { result: "initial 2", status: "completed" });
    assert.deepEqual(calls, ["initial", "initial"]);
});

test("a stale invalidation request that cannot carry over is cancelled without running", async () => {
    const owner = new CausalExecutionOwner<string>();
    owner.invalidate();
    owner.invalidate();
    owner.invalidate();
    let runs = 0;
    const outcome = await owner.request(async () => { runs += 1; return "x"; }, { invalidationGeneration: 2, carryOnInvalidate: false });
    assert.deepEqual(outcome, { status: "cancelled" });
    assert.equal(runs, 0);
});

test("an invalidation request runs its own runner and later ones reuse the settled outcome", async () => {
    const owner = new CausalExecutionOwner<string>();
    const first = await owner.request(async (context) => {
        assert.equal(context.capture(), 5);
        return "five";
    }, { invalidationGeneration: 5 });
    assert.deepEqual(first, { result: "five", status: "completed" });
    let runs = 0;
    const reused = await owner.request(async () => { runs += 1; return "again"; }, { invalidationGeneration: 4 });
    assert.equal(reused, first);
    assert.equal(runs, 0);
    assert.deepEqual(await owner.request(async () => "six"), { result: "six", status: "completed" });
});

test("failInvalidation settles the waiters of a reserved runner as failed", async () => {
    const owner = new CausalExecutionOwner<string>();
    const gate = deferred();
    const started = deferred();
    let runs = 0;
    const keep = owner.request(async (context) => {
        runs += 1;
        context.capture();
        started.resolve();
        await gate.promise;
        return "stale";
    });
    await started.promise;
    const generation = owner.invalidate();
    assert.equal(owner.dirty, true);
    const error = new Error("admission failed");
    owner.failInvalidation(generation, error);
    assert.deepEqual(await keep, { error, status: "failed" });
    assert.equal(owner.dirty, false);
    gate.resolve();
    await settle();
    assert.equal(runs, 1);
    let laterRuns = 0;
    const later = await owner.request(async () => { laterRuns += 1; return "x"; }, { invalidationGeneration: generation });
    assert.deepEqual(later, { error, status: "failed" });
    assert.equal(laterRuns, 0);
});

test("failInvalidation is a no-op after cancel", async () => {
    const owner = new CausalExecutionOwner<string>();
    owner.cancel();
    owner.failInvalidation(1, new Error("ignored"));
    assert.deepEqual(await owner.request(async () => "x"), { status: "cancelled" });
});

test("preserveReservedRunner keeps the reserved runner for the newer generation", async () => {
    const owner = new CausalExecutionOwner<string>();
    const gate = deferred();
    const started = deferred();
    const calls: string[] = [];
    const reserved = async (context: CausalExecutionContext) => {
        calls.push("reserved");
        context.capture();
        started.resolve();
        await gate.promise;
        return `reserved ${calls.length}`;
    };
    const keep = owner.request(reserved);
    await started.promise;
    const generation = owner.invalidate();
    const preserved = owner.request(async () => { calls.push("preserved"); return "preserved"; }, { preserveReservedRunner: true });
    gate.resolve();
    await settle();
    const admitted = owner.request(async () => { calls.push("admission"); return "admission"; }, { invalidationGeneration: generation });
    const expected = { result: "reserved 2", status: "completed" };
    assert.deepEqual(await Promise.all([keep, preserved, admitted]), [expected, expected, expected]);
    assert.deepEqual(calls, ["reserved", "reserved"]);
});

test("a reserved runner that requires admission runs beforeReserved first", async () => {
    const owner = new CausalExecutionOwner<string>();
    const gate = deferred();
    const started = deferred();
    const calls: string[] = [];
    const keep = owner.request(async (context) => {
        calls.push("run");
        context.capture();
        started.resolve();
        await gate.promise;
        return `run ${calls.length}`;
    }, { reservedAdmission: "required" });
    await started.promise;
    const generation = owner.invalidate();
    gate.resolve();
    await settle();
    const admitted = owner.request(async () => "unused", {
        invalidationGeneration: generation,
        beforeReserved: async () => { calls.push("prepare"); }
    });
    assert.deepEqual(await admitted, { result: "run 3", status: "completed" });
    assert.deepEqual(await keep, { result: "run 3", status: "completed" });
    assert.deepEqual(calls, ["run", "prepare", "run"]);
});

test("a failing beforeReserved settles as failed without running the reserved runner", async () => {
    const owner = new CausalExecutionOwner<string>();
    const gate = deferred();
    const started = deferred();
    let runs = 0;
    const keep = owner.request(async (context) => {
        runs += 1;
        context.capture();
        started.resolve();
        await gate.promise;
        return "run";
    }, { reservedAdmission: "required" });
    await started.promise;
    const generation = owner.invalidate();
    gate.resolve();
    await settle();
    const error = new Error("auth refresh failed");
    const admitted = owner.request(async () => "unused", {
        invalidationGeneration: generation,
        beforeReserved: async () => { throw error; }
    });
    assert.deepEqual(await admitted, { error, status: "failed" });
    assert.deepEqual(await keep, { error, status: "failed" });
    assert.equal(runs, 1);
});

test("without reservedAdmission the reserved runner skips beforeReserved", async () => {
    const owner = new CausalExecutionOwner<string>();
    const gate = deferred();
    const started = deferred();
    const calls: string[] = [];
    const keep = owner.request(async (context) => {
        calls.push("run");
        context.capture();
        started.resolve();
        await gate.promise;
        return "run";
    });
    await started.promise;
    const generation = owner.invalidate();
    gate.resolve();
    await settle();
    const admitted = owner.request(async () => "unused", {
        invalidationGeneration: generation,
        beforeReserved: async () => { calls.push("prepare"); }
    });
    assert.deepEqual(await admitted, { result: "run", status: "completed" });
    assert.deepEqual(await keep, { result: "run", status: "completed" });
    assert.deepEqual(calls, ["run", "run"]);
});
