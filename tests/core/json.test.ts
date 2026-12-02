import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_STABLE_JSON_DEPTH, cloneJson, isPlainObject, stableJsonByteLength, stableStringify } from "../../dist/_core/index.js";
import { subscriptionIdFromWireArgs } from "../../dist/subscription.js";

const CIRCULAR = "Value contains a circular JSON reference.";
const TOO_DEEP = "Value exceeds the maximum JSON nesting depth of 100.";

function nestedArray(levels: number): unknown {
    let value: unknown = 0;
    for (let index = 0; index < levels; index += 1) value = [value];
    return value;
}

test("stableStringify sorts keys by code unit and drops undefined object entries", () => {
    assert.equal(stableStringify({ b: 1, B: 2, a: [1, undefined, { d: 2, c: undefined }] }), '{"B":2,"a":[1,null,{"d":2}],"b":1}');
    assert.equal(stableStringify({ b: 1, a: 2 }), stableStringify({ a: 2, b: 1 }));
});

test("stableStringify handles primitives and top-level undefined", () => {
    assert.equal(stableStringify(undefined), undefined);
    assert.equal(stableStringify(null), "null");
    assert.equal(stableStringify("x\n"), '"x\\n"');
    assert.equal(stableStringify(Number.NaN), "null");
    assert.equal(stableStringify(() => 1), undefined);
});

test("stableStringify writes functions inside objects as null and ignores toJSON", () => {
    assert.equal(stableStringify({ f() { return 1; } }), '{"f":null}');
    assert.equal(stableStringify(new Date(0)), "{}");
    assert.equal(stableStringify({ toJSON: () => "ignored", a: 1 }), '{"a":1,"toJSON":null}');
});

test("stableStringify rejects cycles but accepts shared references", () => {
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    assert.throws(() => stableStringify(loop), { message: CIRCULAR });
    const shared = { x: 1 };
    assert.equal(stableStringify({ a: shared, b: [shared] }), '{"a":{"x":1},"b":[{"x":1}]}');
});

test("stableStringify allows exactly MAX_STABLE_JSON_DEPTH levels of nesting", () => {
    assert.equal(MAX_STABLE_JSON_DEPTH, 100);
    assert.equal(stableStringify(nestedArray(100)), `${"[".repeat(100)}0${"]".repeat(100)}`);
    assert.throws(() => stableStringify(nestedArray(101)), { message: TOO_DEEP });
});

test("cloneJson deep-copies through native JSON semantics", () => {
    const source = { a: { b: [1, 2] }, when: new Date(0), skip: undefined };
    const copy = cloneJson(source);
    assert.deepEqual(copy, { a: { b: [1, 2] }, when: "1970-01-01T00:00:00.000Z" });
    assert.notEqual(copy.a, source.a);
});

test("cloneJson turns a value that serializes to undefined into null", () => {
    assert.equal(cloneJson(undefined), null);
    assert.equal(cloneJson(() => 1), null);
});

test("cloneJson calls toJSON exactly once", () => {
    let calls = 0;
    const value = { toJSON() { calls += 1; return { ok: true }; } };
    assert.deepEqual(cloneJson(value), { ok: true });
    assert.equal(calls, 1);
});

test("cloneJson normalizes the native circular error and keeps other errors", () => {
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    assert.throws(() => cloneJson(loop), (error: unknown) => error instanceof Error && !(error instanceof TypeError) && error.message === CIRCULAR);
    const userError = new TypeError("my cyclic thing");
    assert.throws(() => cloneJson({ toJSON() { throw userError; } }), (error: unknown) => error === userError);
    assert.throws(() => cloneJson({ big: 1n }), TypeError);
});

test("cloneJson shares the depth limit with stableStringify", () => {
    assert.deepEqual(cloneJson(nestedArray(100)), nestedArray(100));
    assert.throws(() => cloneJson(nestedArray(101)), { message: TOO_DEEP });
});

test("stableJsonByteLength counts UTF-8 bytes of the canonical form", () => {
    assert.equal(stableJsonByteLength("é"), 4);
    assert.equal(stableJsonByteLength(undefined), 4);
    assert.equal(stableJsonByteLength({ b: 1, a: 2 }), '{"a":2,"b":1}'.length);
});

test("isPlainObject accepts only objects whose prototype is Object.prototype", () => {
    class Box {}
    assert.equal(isPlainObject({}), true);
    assert.equal(isPlainObject({ a: 1 }), true);
    for (const value of [Object.create(null), [], new Date(), new Box(), null, undefined, "x", 1]) {
        assert.equal(isPlainObject(value), false);
    }
});

test("subscriptionIdFromWireArgs joins the name with canonical args", () => {
    assert.equal(subscriptionIdFromWireArgs("todos.list", [{ b: 1, a: 2 }, "x"]), 'todos.list:[{"a":2,"b":1},"x"]');
    assert.equal(subscriptionIdFromWireArgs("todos.list", undefined), "todos.list:[]");
    assert.equal(subscriptionIdFromWireArgs("todos.list", { not: "an array" }), "todos.list:[]");
    assert.equal(subscriptionIdFromWireArgs("q", [undefined]), "q:[null]");
});
