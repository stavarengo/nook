import assert from "node:assert/strict";
import { test } from "node:test";
import {
    QUERY_PATCH_MAX_BYTES, QUERY_PATCH_MAX_DEPTH, QUERY_PATCH_MAX_OPERATIONS, QUERY_PATCH_MAX_VALUE_BYTES, QUERY_PATCH_MAX_VALUE_NODES,
    applyQueryPatch, diffQueryValues, isQueryVersion
} from "../../dist/_core/index.js";

// nest(0) is {}; nest(n) wraps it n times as { a: ... }, so its innermost {} sits at depth n.
function nest(levels: number): Record<string, unknown> {
    let value: Record<string, unknown> = {};
    for (let index = 0; index < levels; index += 1) value = { a: value };
    return value;
}

test("query patch limits", () => {
    assert.equal(QUERY_PATCH_MAX_OPERATIONS, 128);
    assert.equal(QUERY_PATCH_MAX_BYTES, 16384);
    assert.equal(QUERY_PATCH_MAX_DEPTH, 32);
    assert.equal(QUERY_PATCH_MAX_VALUE_BYTES, 1048576);
    assert.equal(QUERY_PATCH_MAX_VALUE_NODES, 32768);
});

test("isQueryVersion accepts exactly requestId, stream and sequence", () => {
    assert.equal(isQueryVersion({ requestId: 1, stream: "s", sequence: 0 }), true);
    const bare = Object.assign(Object.create(null), { requestId: 0, stream: "x".repeat(128), sequence: 3 });
    assert.equal(isQueryVersion(bare), true);
    for (const value of [
        null, [], "v",
        { requestId: 1, stream: "s" },
        { requestId: 1, stream: "s", sequence: 0, extra: 1 },
        { requestId: -1, stream: "s", sequence: 0 },
        { requestId: 1.5, stream: "s", sequence: 0 },
        { requestId: 1, stream: "s", sequence: Number.MAX_SAFE_INTEGER + 1 },
        { requestId: 1, stream: "", sequence: 0 },
        { requestId: 1, stream: "x".repeat(129), sequence: 0 },
        { requestId: 1, stream: 5, sequence: 0 },
        { requestId: 1, stream: "s", sequence: 0, [Symbol("k")]: 1 },
        { get requestId() { return 1; }, stream: "s", sequence: 0 },
        new (class { requestId = 1; stream = "s"; sequence = 0; })()
    ]) {
        assert.equal(isQueryVersion(value), false, JSON.stringify(value));
    }
    const throwing = new Proxy({}, { ownKeys() { throw new Error("trap"); } });
    assert.equal(isQueryVersion(throwing), false);
});

test("diffQueryValues returns no operations for equal values", () => {
    assert.deepEqual(diffQueryValues({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }), []);
    assert.deepEqual(diffQueryValues(null, null), []);
});

test("diffQueryValues sets, removes and recurses into object keys", () => {
    assert.deepEqual(diffQueryValues(1, 2), [{ op: "set", path: [], value: 2 }]);
    assert.deepEqual(diffQueryValues({ a: 1 }, { a: 1, b: 2 }), [{ op: "set", path: ["b"], value: 2 }]);
    assert.deepEqual(diffQueryValues({ a: 1, b: 2 }, { a: 1 }), [{ op: "remove", path: ["b"] }]);
    assert.deepEqual(diffQueryValues({ a: { b: 1 } }, { a: { b: 2 } }), [{ op: "set", path: ["a", "b"], value: 2 }]);
    assert.deepEqual(diffQueryValues({ a: {} }, { a: [] }), [{ op: "set", path: ["a"], value: [] }]);
    assert.deepEqual(diffQueryValues({ a: null }, { a: { b: 1 } }), [{ op: "set", path: ["a"], value: { b: 1 } }]);
});

test("diffQueryValues lists removals before sets", () => {
    assert.deepEqual(diffQueryValues({ gone: 1, kept: 1 }, { kept: 2, added: 3 }), [
        { op: "remove", path: ["gone"] },
        { op: "set", path: ["kept"], value: 2 },
        { op: "set", path: ["added"], value: 3 }
    ]);
});

test("diffQueryValues patches same-length arrays per index", () => {
    assert.deepEqual(diffQueryValues([1, 2, 3], [1, 5, 3]), [{ op: "set", path: [1], value: 5 }]);
    assert.deepEqual(diffQueryValues([{ id: "a", n: 1 }], [{ id: "a", n: 2 }]), [{ op: "set", path: [0, "n"], value: 2 }]);
});

test("diffQueryValues splices between the common prefix and suffix of resized arrays", () => {
    assert.deepEqual(diffQueryValues([1, 2, 3], [1, 9, 2, 3]), [{ op: "splice", path: [], index: 1, deleteCount: 0, items: [9] }]);
    assert.deepEqual(diffQueryValues([1, 2, 3], [1, 3]), [{ op: "splice", path: [], index: 1, deleteCount: 1, items: [] }]);
    assert.deepEqual(diffQueryValues({ list: [] }, { list: [1, 2] }), [{ op: "splice", path: ["list"], index: 0, deleteCount: 0, items: [1, 2] }]);
    assert.deepEqual(diffQueryValues([1, 2], [3, 4, 5]), [{ op: "splice", path: [], index: 0, deleteCount: 2, items: [3, 4, 5] }]);
});

test("diffQueryValues never writes through an unsafe key", () => {
    const withProto = JSON.parse('{"__proto__":1}');
    assert.equal(diffQueryValues(withProto, {}), null);
    assert.equal(diffQueryValues({}, withProto), null);
    assert.equal(diffQueryValues({ constructor: 1 }, { constructor: 2 }), null);
    assert.equal(diffQueryValues({ prototype: 1 }, {}), null);
    assert.deepEqual(diffQueryValues({ constructor: 1, a: 1 }, { constructor: 1, a: 2 }), [{ op: "set", path: ["a"], value: 2 }]);
});

test("diffQueryValues gives up past the operation and byte limits", () => {
    const keys = (count: number, value: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`k${index}`, value]));
    assert.equal(diffQueryValues(keys(128, 0), keys(128, 1))?.length, 128);
    assert.equal(diffQueryValues(keys(129, 0), keys(129, 1)), null);
    assert.equal(diffQueryValues({ a: "" }, { a: "x".repeat(QUERY_PATCH_MAX_BYTES) }), null);
});

test("diffQueryValues returns null for values that are not plain JSON", () => {
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    const hidden = Object.defineProperty({}, "a", { value: 1, enumerable: false });
    const getter = { get a() { return 1; } };
    const extraArrayKey = Object.assign([1], { extra: true });
    for (const value of [
        undefined, () => 1, Number.NaN, Number.POSITIVE_INFINITY, new Date(), new Map(), loop, hidden, getter, extraArrayKey,
        [, 1], { [Symbol("k")]: 1 }, { toJSON() { return 1; } }, nest(QUERY_PATCH_MAX_DEPTH + 1), "x".repeat(QUERY_PATCH_MAX_VALUE_BYTES)
    ]) {
        assert.equal(diffQueryValues(value, {}), null);
        assert.equal(diffQueryValues({}, value), null);
    }
    assert.deepEqual(diffQueryValues(nest(QUERY_PATCH_MAX_DEPTH), nest(QUERY_PATCH_MAX_DEPTH)), []);
});

test("diffQueryValues accepts null-prototype records and returns fresh objects", () => {
    const bare = Object.assign(Object.create(null), { a: 1 });
    assert.deepEqual(diffQueryValues(bare, { a: 1 }), []);
    const next = { a: { b: [1] } };
    const operations = diffQueryValues({}, next);
    assert.deepEqual(operations, [{ op: "set", path: ["a"], value: { b: [1] } }]);
    const [operation] = operations ?? [];
    assert.ok(operation?.op === "set");
    assert.notEqual(operation.value, next.a);
});

test("applyQueryPatch replays what diffQueryValues produced", () => {
    const pairs: [unknown, unknown][] = [
        [1, { a: 1 }],
        [{ a: 1, b: { c: [1, 2, 3] } }, { b: { c: [1, 9, 2, 3], d: true }, e: "x" }],
        [[{ id: 1 }, { id: 2 }, { id: 3 }], [{ id: 1 }, { id: 3 }]],
        [{ list: [] }, { list: [1, 2] }],
        [{ a: [1, 2] }, { a: [3, 4, 5] }]
    ];
    for (const [previous, next] of pairs) {
        const operations = diffQueryValues(previous, next);
        assert.ok(operations);
        assert.deepEqual(applyQueryPatch(previous, operations), { ok: true, value: next });
    }
});

test("applyQueryPatch applies set, remove and splice", () => {
    assert.deepEqual(applyQueryPatch(1, [{ op: "set", path: [], value: { a: 1 } }]), { ok: true, value: { a: 1 } });
    assert.deepEqual(applyQueryPatch({ a: {} }, [{ op: "set", path: ["a", "b"], value: 1 }]), { ok: true, value: { a: { b: 1 } } });
    assert.deepEqual(applyQueryPatch({ a: 1, b: 2 }, [{ op: "remove", path: ["a"] }]), { ok: true, value: { b: 2 } });
    assert.deepEqual(applyQueryPatch([1, 2, 3], [{ op: "splice", path: [], index: 1, deleteCount: 1, items: [9, 8] }]), { ok: true, value: [1, 9, 8, 3] });
    assert.deepEqual(applyQueryPatch([1, 2], [{ op: "set", path: [1], value: 5 }]), { ok: true, value: [1, 5] });
    assert.deepEqual(applyQueryPatch({ a: 1 }, []), { ok: true, value: { a: 1 } });
});

test("applyQueryPatch rejects malformed operations", () => {
    const rejected = [
        "not an array",
        Array.from({ length: QUERY_PATCH_MAX_OPERATIONS + 1 }, () => ({ op: "set", path: [], value: 1 })),
        [{ op: "set", path: [] }],
        [{ op: "set", path: [], value: 1, extra: 1 }],
        [{ op: "remove", path: [] }],
        [{ op: "move", path: ["a"] }],
        [{ op: "set", path: "a", value: 1 }],
        [{ op: "set", path: ["__proto__"], value: 1 }],
        [{ op: "set", path: ["constructor"], value: 1 }],
        [{ op: "set", path: [-1], value: 1 }],
        [{ op: "set", path: Array.from({ length: QUERY_PATCH_MAX_DEPTH + 1 }, () => "a"), value: 1 }],
        [{ op: "splice", path: [], index: 0, deleteCount: 0, items: "x" }],
        [{ op: "splice", path: [], index: 0.5, deleteCount: 0, items: [] }],
        [null]
    ];
    for (const operations of rejected) {
        assert.deepEqual(applyQueryPatch({ a: 1 }, operations), { ok: false });
    }
});

test("applyQueryPatch rejects operations that do not fit the value", () => {
    assert.deepEqual(applyQueryPatch({ a: 1 }, [{ op: "remove", path: ["missing"] }]), { ok: false });
    assert.deepEqual(applyQueryPatch({ a: 1 }, [{ op: "set", path: ["x", "y"], value: 1 }]), { ok: false });
    assert.deepEqual(applyQueryPatch({ a: 1 }, [{ op: "splice", path: ["a"], index: 0, deleteCount: 0, items: [] }]), { ok: false });
    assert.deepEqual(applyQueryPatch([1], [{ op: "splice", path: [], index: 2, deleteCount: 0, items: [] }]), { ok: false });
    assert.deepEqual(applyQueryPatch([1], [{ op: "splice", path: [], index: 0, deleteCount: 2, items: [] }]), { ok: false });
    assert.deepEqual(applyQueryPatch([1], [{ op: "set", path: [1], value: 2 }]), { ok: false });
    assert.deepEqual(applyQueryPatch([1], [{ op: "remove", path: [0] }]), { ok: false });
    assert.deepEqual(applyQueryPatch({ a: 1 }, [{ op: "set", path: [0], value: 2 }]), { ok: false });
    assert.deepEqual(applyQueryPatch(5, [{ op: "set", path: ["a"], value: 2 }]), { ok: false });
    assert.deepEqual(applyQueryPatch(undefined, [{ op: "set", path: [], value: 2 }]), { ok: false });
});

test("applyQueryPatch is atomic and never mutates its inputs", () => {
    const previous = { a: { b: 1 }, list: [1, 2] };
    const operations = [{ op: "set", path: ["a", "b"], value: 2 }, { op: "remove", path: ["missing"] }];
    assert.deepEqual(applyQueryPatch(previous, operations), { ok: false });
    assert.deepEqual(previous, { a: { b: 1 }, list: [1, 2] });
    const splice = [{ op: "splice", path: ["list"], index: 0, deleteCount: 1, items: [{ c: 1 }] }];
    const result = applyQueryPatch(previous, splice);
    assert.deepEqual(result, { ok: true, value: { a: { b: 1 }, list: [{ c: 1 }, 2] } });
    assert.deepEqual(previous, { a: { b: 1 }, list: [1, 2] });
    assert.ok(result.ok);
    const value = result.value as { list: unknown[] };
    assert.notEqual(value.list[0], splice[0]?.items[0]);
});

test("applyQueryPatch rejects a result deeper than QUERY_PATCH_MAX_DEPTH", () => {
    assert.deepEqual(applyQueryPatch(nest(2), [{ op: "set", path: ["a", "a", "a"], value: nest(29) }]), { ok: true, value: nest(32) });
    assert.deepEqual(applyQueryPatch(nest(2), [{ op: "set", path: ["a", "a", "a"], value: nest(30) }]), { ok: false });
});

test("applyQueryPatch can set a key that shadows an Object.prototype method", () => {
    const result = applyQueryPatch({}, [{ op: "set", path: ["toString"], value: 1 }]);
    assert.ok(result.ok);
    assert.equal(Object.getOwnPropertyDescriptor(result.value, "toString")?.value, 1);
});
