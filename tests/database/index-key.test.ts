import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { compareIndexKeys, encodeIndexTuple, indexKeyFromBase64, indexKeyToBase64, MAX_INDEX_KEY_BYTES, prefixUpperBound } from "../../dist/database/index.js";
import type { ScalarValue } from "../../dist/database/index.js";

const bytes = (values: Array<ScalarValue | undefined>): number[] => Array.from(encodeIndexTuple(values));
// Wrapped so Array#sort cannot move `undefined` to the end without asking the comparator.
const sortByKey = <T extends ScalarValue | undefined>(values: T[]): T[] =>
    values.map((value) => ({ key: encodeIndexTuple([value]), value }))
        .sort((left, right) => compareIndexKeys(left.key, right.key))
        .map(({ value }) => value);

describe("index key layout", () => {
    test("starts with the codec version byte", () => {
        assert.deepEqual(bytes([]), [0x01]);
    });

    test("tags absent, false and true with one byte each", () => {
        assert.deepEqual(bytes([undefined, false, true]), [0x01, 0x01, 0x10, 0x11]);
    });

    test("encodes strings as UTF-8 with an escaped NUL and a two-byte terminator", () => {
        assert.deepEqual(bytes(["a"]), [0x01, 0x20, 0x61, 0x00, 0x00]);
        assert.deepEqual(bytes(["a\u0000b"]), [0x01, 0x20, 0x61, 0x00, 0xff, 0x62, 0x00, 0x00]);
        assert.deepEqual(bytes(["é"]), [0x01, 0x20, 0xc3, 0xa9, 0x00, 0x00]);
        assert.deepEqual(bytes([""]), [0x01, 0x20, 0x00, 0x00]);
    });

    test("encodes numbers as big-endian float64 with the sign bit or every bit flipped", () => {
        assert.deepEqual(bytes([0]), [0x01, 0x30, 0x80, 0, 0, 0, 0, 0, 0, 0]);
        assert.deepEqual(bytes([1]), [0x01, 0x30, 0xbf, 0xf0, 0, 0, 0, 0, 0, 0]);
        assert.deepEqual(bytes([-1]), [0x01, 0x30, 0x40, 0x0f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    });

    test("stores -0 as +0", () => {
        assert.deepEqual(bytes([-0]), bytes([0]));
        assert.equal(compareIndexKeys(encodeIndexTuple([-0]), encodeIndexTuple([0])), 0);
    });

    test("rejects NaN and Infinity", () => {
        for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
            assert.throws(() => encodeIndexTuple([value]), { message: "Index keys cannot contain NaN or Infinity." });
        }
    });

    test("rejects values that are not strings, booleans or numbers", () => {
        for (const value of [null, {}, 1n]) {
            assert.throws(() => encodeIndexTuple([value as unknown as ScalarValue]), {
                message: "Index codec v1 only supports string, boolean, and number values."
            });
        }
    });

    test("rejects keys longer than the byte limit", () => {
        assert.equal(MAX_INDEX_KEY_BYTES, 2048);
        assert.equal(encodeIndexTuple(["a".repeat(2044)]).length, 2048);
        assert.throws(() => encodeIndexTuple(["a".repeat(2045)]), { message: "Encoded index key exceeds 2048 bytes." });
        assert.throws(() => encodeIndexTuple(["abcd"], 5), { message: "Encoded index key exceeds 5 bytes." });
    });
});

describe("index key ordering", () => {
    test("orders numbers numerically, negatives included", () => {
        const ordered = [-1e308, -2, -1, -0.5, -Number.MIN_VALUE, 0, Number.MIN_VALUE, 0.5, 1, 2, 1e308];
        const shuffled = [1, -0.5, 1e308, 0, -2, Number.MIN_VALUE, -1e308, 2, -Number.MIN_VALUE, 0.5, -1];
        assert.deepEqual(sortByKey(shuffled), ordered);
    });

    test("orders strings by UTF-8 bytes, which differs from JavaScript < above U+FFFF", () => {
        assert.deepEqual(sortByKey(["b", "aa", "", "a", "ab"]), ["", "a", "aa", "ab", "b"]);
        const bmpHigh = "￿";
        const astral = "😀";
        assert.ok(bmpHigh > astral, "UTF-16 code units put U+FFFF after the surrogate pair");
        assert.equal(compareIndexKeys(encodeIndexTuple([bmpHigh]), encodeIndexTuple([astral])), -1);
    });

    test("sorts a string before any longer string it prefixes, NUL included", () => {
        assert.equal(compareIndexKeys(encodeIndexTuple(["a"]), encodeIndexTuple(["a\u0000"])), -1);
        assert.equal(compareIndexKeys(encodeIndexTuple(["a\u0000"]), encodeIndexTuple(["a\u0001"])), -1);
    });

    test("puts absent before false, true, strings and numbers in one field position", () => {
        assert.deepEqual(sortByKey([7, "x", true, undefined, false]), [undefined, false, true, "x", 7]);
    });

    test("compares tuples field by field", () => {
        assert.equal(compareIndexKeys(encodeIndexTuple(["a", 2]), encodeIndexTuple(["b", 1])), -1);
        assert.equal(compareIndexKeys(encodeIndexTuple(["a", 2]), encodeIndexTuple(["a", 1])), 1);
        assert.equal(compareIndexKeys(encodeIndexTuple([undefined, 9]), encodeIndexTuple([false, 0])), -1);
    });
});

describe("compareIndexKeys and prefixUpperBound", () => {
    test("compares unsigned bytes, then length", () => {
        assert.equal(compareIndexKeys(Uint8Array.from([1, 0xff]), Uint8Array.from([1, 0x01])), 1);
        assert.equal(compareIndexKeys(Uint8Array.from([1, 2]), Uint8Array.from([1, 2, 3])), -1);
        assert.equal(compareIndexKeys(Uint8Array.from([1, 2, 3]), Uint8Array.from([1, 2])), 1);
        assert.equal(compareIndexKeys(Uint8Array.from([1, 2]), Uint8Array.from([1, 2])), 0);
    });

    test("increments the last byte that is not 0xff and drops the rest", () => {
        const prefix = Uint8Array.from([1, 2, 0xff]);
        assert.deepEqual(Array.from(prefixUpperBound(prefix) ?? []), [1, 3]);
        assert.deepEqual(Array.from(prefix), [1, 2, 0xff], "the input is not modified");
        assert.deepEqual(Array.from(prefixUpperBound(Uint8Array.from([1, 0x20])) ?? []), [1, 0x21]);
    });

    test("returns null when every byte is 0xff", () => {
        assert.equal(prefixUpperBound(Uint8Array.from([0xff, 0xff])), null);
        assert.equal(prefixUpperBound(new Uint8Array()), null);
    });

    test("the upper bound sorts after every key with that prefix", () => {
        const upper = prefixUpperBound(encodeIndexTuple(["a"]));
        assert.ok(upper);
        assert.equal(compareIndexKeys(encodeIndexTuple(["a", 1e308]), upper), -1);
        assert.equal(compareIndexKeys(encodeIndexTuple(["b"]), upper), 1);
    });

    test("round-trips keys through base64url", () => {
        assert.equal(indexKeyToBase64(Uint8Array.from([0xfb, 0xff])), "-_8");
        const key = encodeIndexTuple(["x", 3, true, undefined]);
        assert.deepEqual(indexKeyFromBase64(indexKeyToBase64(key)), key);
    });
});
