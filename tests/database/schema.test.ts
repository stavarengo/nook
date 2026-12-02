import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
    boolean,
    BUILTIN_CREATION_INDEX,
    DATABASE_API_VERSION,
    fieldForTable,
    fullIndexFields,
    id,
    INDEX_CODEC_VERSION,
    indexesForTable,
    indexForTable,
    isFieldKind,
    materializeRowDefaults,
    METADATA_FIELDS,
    number,
    resolveFieldValue,
    serializeSchema,
    string,
    table,
    userId,
    validateDatabaseString,
    validateFieldValue,
    validateScalar,
    valueForRowField
} from "../../dist/database/index.js";
import type { Schema, SerializedTable } from "../../dist/database/index.js";

const nameRule = "must start with a letter and contain only letters, numbers, and underscores.";

describe("field builders", () => {
    test("build each kind", () => {
        assert.equal(string().kind, "string");
        assert.equal(boolean().kind, "boolean");
        assert.equal(number().kind, "number");
        assert.equal(userId().kind, "userId");
        const ref = id("users");
        assert.equal(ref.kind, "id");
        assert.equal(ref.refTable, "users");
    });

    test("default() and optional() return new fields and leave the original alone", () => {
        const base = string();
        const withDefault = base.default("x");
        const optional = withDefault.optional();
        assert.equal(withDefault.defaultValue, "x");
        assert.equal(optional.defaultValue, "x");
        assert.equal(optional.optionalValue, true);
        assert.equal(Object.hasOwn(base, "defaultValue"), false);
        assert.equal(base.optionalValue, undefined);
        assert.equal(typeof optional.default, "function");
    });

    test("id() validates the referenced table name", () => {
        assert.throws(() => id("1users"), { message: `Referenced table name "1users" ${nameRule}` });
    });
});

describe("table()", () => {
    test("validates field names and reserves metadata fields", () => {
        assert.throws(() => table({ "bad-name": string() }), { message: `Field name "bad-name" ${nameRule}` });
        for (const reserved of ["id", "createdAt", "updatedAt"]) {
            assert.throws(() => table({ [reserved]: string() }), { message: `Field name "${reserved}" is reserved for Nook metadata.` });
        }
    });

    test("index() appends to a copy", () => {
        const base = table({ a: string(), b: number() });
        const indexed = base.index("by_a", ["a"]);
        const twice = indexed.index("by_b_a", ["b", "a"]);
        assert.deepEqual(base.indexes, []);
        assert.deepEqual(indexed.indexes, [{ fields: ["a"], name: "by_a" }]);
        assert.deepEqual(twice.indexes, [{ fields: ["a"], name: "by_a" }, { fields: ["b", "a"], name: "by_b_a" }]);
        assert.equal(twice.kind, "table");
    });

    test("index() accepts metadata fields", () => {
        assert.deepEqual(table({ a: string() }).index("by_updated", ["updatedAt"]).indexes, [{ fields: ["updatedAt"], name: "by_updated" }]);
    });

    test("index() rejects bad definitions", () => {
        const base = table({ a: string() });
        assert.throws(() => base.index("1x", ["a"]), { message: `Index name "1x" ${nameRule}` });
        assert.throws(() => base.index("by_creation", ["a"]), { message: `Index name "by_creation" is reserved by Nook.` });
        assert.throws(() => base.index("x", []), { message: "Index x must declare at least one field." });
        assert.throws(() => base.index("x", "a" as unknown as string[]), { message: "Index x must declare at least one field." });
        assert.throws(() => base.index("x", ["a"]).index("x", ["a"]), { message: "Duplicate index name: x" });
        assert.throws(() => base.index("x", ["a", "a"]), { message: "Index x repeats field a." });
        assert.throws(() => base.index("x", ["zz"]), { message: "Index x references unknown field zz." });
    });
});

describe("serializeSchema()", () => {
    test("normalizes tables, fields and indexes", () => {
        const schema: Schema = {
            users: table({ name: string() }),
            posts: table({
                author: id("users"),
                owner: userId().optional(),
                score: number().default(0),
                draft: boolean().default(true).optional()
            }).index("by_author", ["author"])
        };
        assert.deepEqual(serializeSchema(schema), {
            users: { fields: { name: { kind: "string" } }, indexes: [], kind: "table" },
            posts: {
                fields: {
                    author: { kind: "id", refTable: "users" },
                    owner: { kind: "userId", optional: true },
                    score: { defaultValue: 0, kind: "number" },
                    draft: { defaultValue: true, kind: "boolean", optional: true }
                },
                indexes: [{ fields: ["author"], name: "by_author" }],
                kind: "table"
            }
        });
    });

    test("treats a missing schema as empty", () => {
        assert.deepEqual(serializeSchema(undefined), {});
    });

    test("rejects bad tables and fields", () => {
        const cases: Array<[unknown, string]> = [
            [{ "bad-table": table({}) }, `Table name "bad-table" ${nameRule}`],
            [{ t: { kind: "view", fields: {}, indexes: [] } }, "Invalid table definition for t."],
            [{ t: { kind: "table", fields: [], indexes: [] } }, "Invalid fields definition for t."],
            [{ t: { kind: "table", fields: null, indexes: [] } }, "Invalid fields definition for t."],
            [{ t: { kind: "table", fields: { "b-ad": { kind: "string" } }, indexes: [] } }, `Field name "b-ad" ${nameRule}`],
            [{ t: { kind: "table", fields: { id: { kind: "string" } }, indexes: [] } }, `Field name "id" is reserved for Nook metadata.`],
            [{ t: { kind: "table", fields: { f: { kind: "date" } }, indexes: [] } }, "Unsupported field kind for t.f: date"],
            [{ t: { kind: "table", fields: { f: null }, indexes: [] } }, "Unsupported field kind for t.f: undefined"],
            [{ t: { kind: "table", fields: { f: { kind: "id" } }, indexes: [] } }, "ID field t.f must reference a table."],
            [{ t: { kind: "table", fields: { f: { kind: "id", refTable: "2x" } }, indexes: [] } }, `Referenced table name "2x" ${nameRule}`],
            [{ t: { kind: "table", fields: { f: { kind: "userId", refTable: "t" } }, indexes: [] } }, "User reference t.f cannot reference a table."],
            [{ t: table({ f: string().default(5 as unknown as string) }) }, "Expected t.f default to be a string."],
            [{ t: table({ f: number().default(Number.NaN) }) }, "Expected t.f default to be a finite number. NaN and Infinity cannot be stored."],
            [{ t: table({ f: id("missing") }) }, "ID field t.f references unknown table missing."]
        ];
        for (const [schema, message] of cases) {
            assert.throws(() => serializeSchema(schema as Schema), { message }, message);
        }
    });

    test("rejects bad indexes", () => {
        const withIndexes = (indexes: unknown): Schema => ({ t: { ...table({ a: string() }), indexes } as unknown as Schema[string] });
        const cases: Array<[unknown, string]> = [
            [{}, "Indexes for t must be an array."],
            [[null], "Invalid index definition on t."],
            [[{ name: 1, fields: ["a"] }], "Invalid index definition on t."],
            [[{ name: "1x", fields: ["a"] }], `Index name "1x" ${nameRule}`],
            [[{ name: "by_creation", fields: ["a"] }], `Index name "by_creation" is reserved by Nook.`],
            [[{ name: "x", fields: [] }], "Index t.x must declare at least one field."],
            [[{ name: "x", fields: ["a"] }, { name: "x", fields: ["a"] }], "Duplicate index name on t: x"],
            [[{ name: "x", fields: [1] }], "Index t.x contains an invalid field name."],
            [[{ name: "x", fields: ["1a"] }], `Index field name "1a" ${nameRule}`],
            [[{ name: "x", fields: ["a", "a"] }], "Index t.x repeats field a."],
            [[{ name: "x", fields: ["zz"] }], "Index t.x references unknown field zz."]
        ];
        for (const [indexes, message] of cases) {
            assert.throws(() => serializeSchema(withIndexes(indexes)), { message }, message);
        }
    });
});

describe("index and field lookup", () => {
    const serialized: SerializedTable = serializeSchema({ t: table({ a: string() }).index("by_a", ["a"]) }).t;

    test("extends every index with createdAt and id unless listed", () => {
        assert.deepEqual(fullIndexFields({ fields: ["a"], name: "x" }), ["a", "createdAt", "id"]);
        assert.deepEqual(fullIndexFields({ fields: ["createdAt"], name: "x" }), ["createdAt", "id"]);
        assert.deepEqual(fullIndexFields({ fields: ["id"], name: "x" }), ["id", "createdAt"]);
        assert.deepEqual(fullIndexFields({ fields: [], name: BUILTIN_CREATION_INDEX }), ["createdAt", "id"]);
    });

    test("lists the built-in creation index first", () => {
        assert.deepEqual(indexesForTable(serialized), [{ fields: [], name: "by_creation" }, { fields: ["a"], name: "by_a" }]);
        assert.deepEqual(indexForTable(serialized, "by_a"), { fields: ["a"], name: "by_a" });
        assert.equal(indexForTable(serialized, "nope"), null);
    });

    test("types metadata fields as strings and returns null for unknown fields", () => {
        assert.deepEqual(fieldForTable(serialized, "createdAt"), { kind: "string" });
        assert.deepEqual(fieldForTable(serialized, "a"), { kind: "string" });
        assert.equal(fieldForTable(serialized, "toString"), null);
    });

    test("exposes the API constants", () => {
        assert.equal(DATABASE_API_VERSION, 1);
        assert.equal(INDEX_CODEC_VERSION, 1);
        assert.equal(BUILTIN_CREATION_INDEX, "by_creation");
        assert.deepEqual([...METADATA_FIELDS], ["id", "createdAt", "updatedAt"]);
        assert.equal(isFieldKind("userId"), true);
        assert.equal(isFieldKind("date"), false);
        assert.equal(isFieldKind(1), false);
    });
});

describe("value validation", () => {
    test("rejects NUL and unpaired surrogates in strings", () => {
        assert.throws(() => validateDatabaseString("a\u0000", "p"), { message: "Value for p cannot contain a NUL character." });
        for (const value of ["\ud800", "\ud800x", "x\udc00", "\udc00\ud800"]) {
            assert.throws(() => validateDatabaseString(value, "p"), { message: "Value for p cannot contain an unpaired UTF-16 surrogate." });
        }
        assert.doesNotThrow(() => validateDatabaseString("😀 ok", "p"));
    });

    test("checks each kind", () => {
        const cases: Array<[string, unknown, string]> = [
            ["string", undefined, "Missing value for p"],
            ["string", 1, "Expected p to be a string."],
            ["id", null, "Expected p to be a string."],
            ["userId", "", "Expected p to be a non-empty user ID."],
            ["userId", "a\u0000", "Value for p cannot contain a NUL character."],
            ["boolean", "true", "Expected p to be a boolean."],
            ["number", "1", "Expected p to be a number."],
            ["number", Number.NaN, "Expected p to be a finite number. NaN and Infinity cannot be stored."],
            ["number", Number.NEGATIVE_INFINITY, "Expected p to be a finite number. NaN and Infinity cannot be stored."]
        ];
        for (const [kind, value, message] of cases) {
            assert.throws(() => validateScalar({ kind: kind as "string" }, value, "p"), { message }, message);
        }
        assert.doesNotThrow(() => validateScalar({ kind: "number" }, -0, "p"));
        assert.doesNotThrow(() => validateScalar({ kind: "number" }, 2 ** 60, "p"));
        assert.doesNotThrow(() => validateScalar({ kind: "string" }, "", "p"));
    });

    test("lets an optional field be absent but not null", () => {
        assert.doesNotThrow(() => validateFieldValue({ kind: "string", optional: true }, undefined, "p"));
        assert.throws(() => validateFieldValue({ kind: "string" }, undefined, "p"), { message: "Missing value for p" });
        assert.throws(() => validateFieldValue({ kind: "string", optional: true }, null, "p"), { message: "Expected p to be a string." });
    });
});

describe("row values", () => {
    const serialized = serializeSchema({
        t: table({
            title: string(),
            done: boolean().default(false),
            note: string().optional(),
            tag: string().default("none").optional()
        })
    }).t;

    test("resolve the stored value, else the default, else undefined", () => {
        assert.equal(resolveFieldValue(serialized.fields.done, { done: true }, "done"), true);
        assert.equal(resolveFieldValue(serialized.fields.done, {}, "done"), false);
        assert.equal(resolveFieldValue(serialized.fields.note, {}, "note"), undefined);
    });

    test("valueForRowField validates and rejects unknown fields", () => {
        assert.equal(valueForRowField("t", serialized, { title: "x" }, "done"), false);
        assert.equal(valueForRowField("t", serialized, { title: "x" }, "note"), undefined);
        assert.equal(valueForRowField("t", serialized, { id: "r1" }, "id"), "r1");
        assert.throws(() => valueForRowField("t", serialized, {}, "zz"), { message: "Unknown field t.zz." });
        assert.throws(() => valueForRowField("t", serialized, {}, "title"), { message: "Missing value for t.title" });
    });

    test("materializeRowDefaults fills defaults, drops absent optionals and keeps unknown stored fields", () => {
        const stored = { title: "x", note: undefined, extra: 1 };
        assert.deepEqual(materializeRowDefaults("t", serialized, stored), { title: "x", done: false, tag: "none", extra: 1 });
        assert.equal(Object.hasOwn(materializeRowDefaults("t", serialized, stored), "note"), false);
        assert.deepEqual(stored, { title: "x", note: undefined, extra: 1 }, "the input row is not modified");
        assert.throws(() => materializeRowDefaults("t", serialized, {}), { message: "Missing value for t.title" });
        assert.throws(() => materializeRowDefaults("t", serialized, { title: 1 }), { message: "Expected t.title to be a string." });
    });
});
