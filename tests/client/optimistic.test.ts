// optimistic: the prediction layer over server bases (apply, rebase, rollback, ack).
import assert from "node:assert/strict";
import { test } from "node:test";
import { HELD, OptimisticLayer, UnconfirmedRow, applyPredictedWrites, runWriteProgram } from "../../dist/client/optimistic.js";
import type { OptimisticView, WriteProgram, WriteStep } from "../../dist/_core/index.js";

type Row = { [key: string]: unknown; id: string };
type DescribeCall = { request: { kind: string; name: string }; wanted: () => boolean; resolve: (value: unknown) => void; reject: (error: unknown) => void };

const LIMITS = { maxBytesRead: 1_000_000, maxDirectGets: 100, maxIndexKeyBytes: 1024, maxRowsRead: 1000, maxRowsReturned: 1000, maxValueBytes: 100_000, maxWrites: 100 };
const TODO_FIELDS = { title: { kind: "string" as const }, done: { kind: "boolean" as const } };
const VIEW: OptimisticView = { kind: "range", table: "t_todos", sortFields: ["createdAt", "id"], order: "asc", clauses: [] };
const OPEN_VIEW: OptimisticView = { ...VIEW, clauses: [{ field: "done", op: "eq", value: false }] };

const program = (steps: WriteStep[]): WriteProgram => ({ version: 1, limits: LIMITS, steps });
// addTodo(ctx, title): return await ctx.db.todos.insert({ title, done: false })
const ADD_TODO = program([
    {
        kind: "insert",
        table: "t_todos",
        name: "row",
        value: { kind: "object", entries: [{ key: "title", value: { kind: "argument", index: 0 } }, { key: "done", value: { kind: "literal", value: false } }] },
        fields: TODO_FIELDS,
        indexes: [["done"]]
    },
    { kind: "return", value: { kind: "variable", name: "row" } }
]);
// complete(ctx, id): await ctx.db.todos.update(id, { done: true })
const COMPLETE = program([{
    kind: "update",
    table: "t_todos",
    id: { kind: "argument", index: 0 },
    patch: { kind: "object", entries: [{ key: "done", value: { kind: "literal", value: true } }] },
    fields: TODO_FIELDS,
    indexes: [["done"]]
}]);
const REMOVE = program([{ kind: "delete", table: "t_todos", id: { kind: "argument", index: 0 } }]);

const row = (id: string, title: string, minute: number, done = false): Row => {
    const at = `2026-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`;
    return { id, title, done, createdAt: at, updatedAt: at };
};
const MILK = row("r1", "Milk", 1);
const EGGS = row("r2", "Eggs", 2);

/** A layer whose host plays the transport: it shows what the layer emits and records describes and resyncs. */
function harness() {
    const shown = new Map<string, unknown>();
    const emits: { id: string; value: unknown; invalidation?: boolean }[] = [];
    const describes: DescribeCall[] = [];
    const resyncs: string[] = [];
    const layer = new OptimisticLayer({
        emit(id, value, invalidation) {
            shown.set(id, value);
            emits.push({ id, value, invalidation });
        },
        current: (id) => shown.get(id),
        describe: (request, wanted) => new Promise((resolve, reject) => describes.push({ request, wanted, resolve, reject })),
        resync: (id) => resyncs.push(id)
    });
    /** A server value as the transport hands it over: shown unless the layer holds it. */
    const server = (id: string, value: unknown, invalidation = false) => {
        const result = layer.serverValue(id, value, invalidation);
        if (result !== HELD) shown.set(id, result);
        return result;
    };
    const answer = async (name: string, result: unknown) => {
        const call = describes.find((candidate) => candidate.request.name === name);
        assert.ok(call, `no describe request for ${name}`);
        describes.splice(describes.indexOf(call), 1);
        call.resolve(result);
        await new Promise((resolve) => setImmediate(resolve));
    };
    return { layer, shown, emits, describes, resyncs, server, answer };
}

async function withTodosView(view: OptimisticView = VIEW, base: Row[] = [MILK]) {
    const h = harness();
    h.layer.connect(true);
    h.layer.watch({ args: [], name: "todos", subscriptionId: "s1" });
    await h.answer("todos", view);
    h.server("s1", base);
    for (const [name, steps] of [["addTodo", ADD_TODO], ["complete", COMPLETE], ["remove", REMOVE]] as const) {
        h.layer.prefetch(name);
        await h.answer(name, steps);
    }
    return h;
}

const titles = (value: unknown) => (value as Row[]).map((item) => item.title);
const AUTH = { userId: "guest:alice", isGuest: true };

test("asks the server to describe watched queries and prefetched mutations, only once connected to a server that offers it", async () => {
    const h = harness();
    h.layer.watch({ args: [{ list: "home" }], name: "todos", subscriptionId: "s1" });
    h.layer.prefetch("addTodo");
    assert.equal(h.describes.length, 0);
    assert.equal(h.layer.predict("addTodo", ["Bread"], AUTH), null);
    h.layer.connect(true);
    assert.deepEqual(h.describes.map((call) => call.request), [
        { kind: "view", name: "todos", args: [{ list: "home" }] },
        { kind: "mutation", name: "addTodo" }
    ]);
});

test("apply: a predicted insert shows at once with a 36-character temporary id and a newer timestamp", async () => {
    const h = await withTodosView();
    const prediction = h.layer.predict("addTodo", ["Bread"], AUTH);
    assert.ok(prediction);
    assert.equal(prediction.exclusive, true);
    const shown = h.shown.get("s1") as Row[];
    assert.deepEqual(titles(shown), ["Milk", "Bread"]);
    const predicted = shown[1];
    assert.match(predicted.id, /^new-[0-9a-z]{13}-0{17}1$/);
    assert.equal(predicted.id.length, 36);
    assert.equal(predicted.done, false);
    assert.equal(predicted.createdAt, predicted.updatedAt);
    assert.ok(Date.parse(String(predicted.createdAt)) > Date.parse(String(MILK.createdAt)));
});

test("rebase: a new server value re-runs the pending prediction over it", async () => {
    const h = await withTodosView();
    h.layer.predict("addTodo", ["Bread"], AUTH);
    const shownNow = h.server("s1", [MILK, EGGS]);
    assert.deepEqual(titles(shownNow), ["Milk", "Eggs", "Bread"]);
});

test("rollback: a call that ends without a reply drops its prediction and shows the server value", async () => {
    const h = await withTodosView();
    const prediction = h.layer.predict("addTodo", ["Bread"], AUTH);
    assert.deepEqual(titles(h.shown.get("s1")), ["Milk", "Bread"]);
    prediction?.done();
    assert.deepEqual(h.shown.get("s1"), [MILK]);
});

test("ack: server values held while the call runs replace the prediction in one step, and the temporary id maps to the server id", async () => {
    const h = await withTodosView();
    const prediction = h.layer.predict("addTodo", ["Bread"], AUTH);
    assert.ok(prediction);
    const temporary = (h.shown.get("s1") as Row[])[1].id;
    prediction.prepare(["Bread"]);
    const bread = row("srv-bread", "Bread", 3);
    assert.equal(h.server("s1", [MILK, bread]), HELD);
    assert.deepEqual(titles(h.shown.get("s1")), ["Milk", "Bread"]);
    const emitted = h.emits.length;
    prediction.done({ result: bread, stale: false });
    assert.deepEqual(h.shown.get("s1"), [MILK, bread]);
    assert.equal(h.emits.length, emitted + 1);
    assert.deepEqual(h.layer.resolve([{ id: temporary }, "plain"]), [{ id: "srv-bread" }, "plain"]);
});

test("a later call that names an unconfirmed temporary id is refused", async () => {
    const h = await withTodosView();
    h.layer.predict("addTodo", ["Bread"], AUTH);
    const temporary = (h.shown.get("s1") as Row[])[1].id;
    assert.throws(() => h.layer.resolve([temporary]), UnconfirmedRow);
    assert.deepEqual(h.layer.resolve([temporary], false), [temporary]);
});

test("a stale ack fetches every view again", async () => {
    const h = await withTodosView();
    h.layer.watch({ args: [], name: "other", subscriptionId: "s2" });
    const prediction = h.layer.predict("addTodo", ["Bread"], AUTH);
    prediction?.prepare(["Bread"]);
    h.server("s1", [MILK]);
    prediction?.done({ result: null, stale: true });
    assert.deepEqual(new Set(h.resyncs), new Set(["s1", "s2"]));
});

test("update and delete predictions patch and remove rows; a row that leaves a filtered view disappears", async () => {
    const h = await withTodosView(OPEN_VIEW, [MILK, EGGS]);
    const complete = h.layer.predict("complete", ["r1"], AUTH);
    assert.equal(complete?.exclusive, true);
    assert.deepEqual(titles(h.shown.get("s1")), ["Eggs"]);
    h.layer.predict("remove", ["r2"], AUTH);
    assert.deepEqual(h.shown.get("s1"), []);
    complete?.done();
    assert.deepEqual(titles(h.shown.get("s1")), ["Milk"]);
});

test("barrier: a call the client cannot predict hides later predictions until it ends", async () => {
    const h = await withTodosView();
    h.layer.prefetch("importAll");
    await h.answer("importAll", null);
    const barrier = h.layer.predict("importAll", [], AUTH);
    assert.equal(barrier?.exclusive, false);
    h.layer.predict("addTodo", ["Bread"], AUTH);
    assert.deepEqual(h.shown.get("s1"), [MILK]);
    barrier?.done({ result: null, stale: false });
    assert.deepEqual(titles(h.shown.get("s1")), ["Milk", "Bread"]);
});

test("a full limited page keeps the server value when a prediction would move a row past its end", async () => {
    const h = await withTodosView({ ...VIEW, limit: 2 }, [MILK, EGGS]);
    h.layer.predict("addTodo", ["Bread"], AUTH);
    assert.deepEqual(h.shown.get("s1"), [MILK, EGGS]);
});

test("stop returns each subscription's newest server value, held or not, and turns predictions off", async () => {
    const h = await withTodosView();
    const prediction = h.layer.predict("addTodo", ["Bread"], AUTH);
    prediction?.prepare(["Bread"]);
    h.server("s1", [MILK, EGGS]);
    assert.deepEqual([...h.layer.stop()], [["s1", { value: [MILK, EGGS], invalidation: false }]]);
});

test("runWriteProgram refuses what it cannot reproduce exactly", () => {
    const read = (_table: string, id: string) => (id === "r1" ? MILK : undefined);
    const ids = () => "new-0000000000000-000000000000000001";
    const run = (value: WriteProgram, args: unknown[] = ["Bread"], auth: Record<string, unknown> = AUTH) => runWriteProgram(value, args, auth, read, "2026-02-01T00:00:00.000Z", ids);
    assert.equal(run({ ...ADD_TODO, version: 2 } as unknown as WriteProgram), null, "unknown version");
    assert.equal(run({ ...ADD_TODO, limits: { ...LIMITS, maxWrites: -1 } }), null, "invalid limits");
    assert.equal(run(program([{ kind: "throw" }])), null, "a throw rolls back on the server");
    assert.equal(run(ADD_TODO, [42]), null, "a value of the wrong type");
    assert.equal(run(program([{ kind: "get", table: "t_todos", id: { kind: "argument", index: 0 }, name: "row" }]), ["missing"]), null, "a row this client does not hold");
    const authInsert = program([{ ...(ADD_TODO.steps[0] as Extract<WriteStep, { kind: "insert" }>), value: { kind: "object", entries: [{ key: "title", value: { kind: "auth", property: "token" } }] } }]);
    assert.equal(run(authInsert), null, "an auth field outside the allowed list");
    const loop = program([{ kind: "for", array: { kind: "argument", index: 0 }, item: "item", body: [] }]);
    assert.deepEqual(run(loop, [Array.from({ length: 9_000 })]), [], "9 000 iterations fit the step budget");
    assert.equal(run(loop, [Array.from({ length: 10_001 })]), null, "more than 10 000 steps");
    assert.deepEqual(run(ADD_TODO), [{
        kind: "insert",
        table: "t_todos",
        row: { title: "Bread", done: false, id: "new-0000000000000-000000000000000001", createdAt: "2026-02-01T00:00:00.000Z", updatedAt: "2026-02-01T00:00:00.000Z" }
    }]);
});

test("applyPredictedWrites on a get view follows inserts, patches and deletes of that id", () => {
    const view: OptimisticView = { kind: "get", table: "t_todos", id: "r1" };
    const patched = applyPredictedWrites(view, MILK, [{ kind: "update", table: "t_todos", id: "r1", patch: { done: true, title: undefined }, updatedAt: "2026-03-01T00:00:00.000Z" }], () => undefined);
    assert.deepEqual(patched, { id: "r1", done: true, createdAt: MILK.createdAt, updatedAt: "2026-03-01T00:00:00.000Z" });
    assert.equal(applyPredictedWrites(view, MILK, [{ kind: "delete", table: "t_todos", id: "r1" }], () => undefined), null);
    assert.equal(applyPredictedWrites(view, MILK, [{ kind: "delete", table: "other", id: "r1" }], () => undefined), MILK);
});
