import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { assertAppChangeVersion, assertTransactionDeadline, APP_CHANGE_JOURNAL_LIMITS, appChangePageSize } from "../../dist/database/index.js";
import { jsonByteLength } from "../../dist/database/json-bytes.js";

describe("change journal helpers", () => {
    test("expose the journal limits", () => {
        assert.deepEqual(APP_CHANGE_JOURNAL_LIMITS, {
            maxChanges: 256,
            maxTransactionBytes: 65536,
            maxTransactions: 256,
            maxRetainedBytes: 2097152,
            defaultPageSize: 32,
            maxPageSize: 128
        });
    });

    test("accept nonnegative safe integer versions only", () => {
        assert.doesNotThrow(() => assertAppChangeVersion(0));
        assert.doesNotThrow(() => assertAppChangeVersion(Number.MAX_SAFE_INTEGER));
        for (const version of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
            assert.throws(() => assertAppChangeVersion(version), { message: "A database change version must be a nonnegative safe integer." });
        }
    });

    test("default the page size to 32 and bound it to 1..128", () => {
        assert.equal(appChangePageSize(), 32);
        assert.equal(appChangePageSize({}), 32);
        assert.equal(appChangePageSize({ limit: 1 }), 1);
        assert.equal(appChangePageSize({ limit: 128 }), 128);
        for (const limit of [0, 129, 2.5, Number.NaN]) {
            assert.throws(() => appChangePageSize({ limit }), { message: "A database change page must contain between 1 and 128 transactions." });
        }
    });
});

describe("assertTransactionDeadline", () => {
    test("passes without a deadline or before it", () => {
        assert.doesNotThrow(() => assertTransactionDeadline(undefined));
        assert.doesNotThrow(() => assertTransactionDeadline(Date.now() + 60_000));
    });

    test("throws at or after the deadline and for a non-finite deadline", () => {
        for (const deadline of [Date.now(), Date.now() - 1, Number.NaN, Number.POSITIVE_INFINITY]) {
            assert.throws(() => assertTransactionDeadline(deadline), { message: "Database transaction timed out." });
        }
    });
});

describe("jsonByteLength", () => {
    test("counts UTF-8 bytes of plain JSON.stringify output", () => {
        assert.equal(jsonByteLength({ a: "é" }), 10);
        assert.equal(jsonByteLength("😀"), 6);
        assert.equal(jsonByteLength([1, 2]), 5);
    });

    test("keeps key order and treats undefined and null as null", () => {
        assert.equal(jsonByteLength({ b: 1, a: 22 }), '{"b":1,"a":22}'.length);
        assert.equal(jsonByteLength(undefined), 4);
        assert.equal(jsonByteLength(null), 4);
        assert.equal(jsonByteLength({ skipped: undefined }), 2);
    });
});
