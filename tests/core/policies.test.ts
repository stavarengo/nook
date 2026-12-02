import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
    DailyUsageCounter, INSPECT_SYSTEM_PATHS, JWKS_MAX_KEY_FIELDS, JWKS_MAX_KEYS, JWKS_MAX_KID_LENGTH,
    JWKS_MAX_ROOT_FIELDS, dayWindowStart, errorMessage, isEnoent, isExactLoopbackHostname,
    isInspectSystemPath, parseRuntimeEs256Jwks
} from "../../dist/_core/index.js";
import { tempRoot } from "../helpers/guard.ts";

const coordinate = "A".repeat(43);
const key = (overrides: Record<string, unknown> = {}) => ({ kty: "EC", crv: "P-256", alg: "ES256", kid: "k1", x: coordinate, y: coordinate, ...overrides });
const NOT_BOUNDED = "JWKS document was not a bounded object.";
const NO_KEY_SET = "JWKS document did not contain a bounded signing-key set.";
const INVALID_KEY = "JWKS document contained an invalid signing key.";

test("JWKS limits", () => {
    assert.equal(JWKS_MAX_KEYS, 32);
    assert.equal(JWKS_MAX_KEY_FIELDS, 16);
    assert.equal(JWKS_MAX_ROOT_FIELDS, 8);
    assert.equal(JWKS_MAX_KID_LENGTH, 128);
});

test("parseRuntimeEs256Jwks keeps only the ES256 key fields", () => {
    assert.deepEqual(parseRuntimeEs256Jwks({ keys: [key({ use: "sig", extra: "dropped" }), key({ kid: "k2" })] }), [
        { alg: "ES256", crv: "P-256", kid: "k1", kty: "EC", use: "sig", x: coordinate, y: coordinate },
        { alg: "ES256", crv: "P-256", kid: "k2", kty: "EC", x: coordinate, y: coordinate }
    ]);
    const many = Array.from({ length: JWKS_MAX_KEYS }, (_, index) => key({ kid: `k${index}` }));
    assert.equal(parseRuntimeEs256Jwks({ keys: many }).length, 32);
    assert.equal(parseRuntimeEs256Jwks({ keys: [key({ kid: "k".repeat(128) })] }).length, 1);
});

test("parseRuntimeEs256Jwks rejects an unbounded document", () => {
    const wide = Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`f${index}`, 1]));
    for (const value of [null, [], "jwks", Object.create(null), { ...wide, keys: [key()] }]) {
        assert.throws(() => parseRuntimeEs256Jwks(value), { message: NOT_BOUNDED });
    }
});

test("parseRuntimeEs256Jwks rejects a missing, empty or oversized key set", () => {
    const tooMany = Array.from({ length: 33 }, (_, index) => key({ kid: `k${index}` }));
    for (const value of [{}, { keys: {} }, { keys: [] }, { keys: tooMany }]) {
        assert.throws(() => parseRuntimeEs256Jwks(value), { message: NO_KEY_SET });
    }
});

test("parseRuntimeEs256Jwks rejects any key outside the exact shape", () => {
    const keyWithExtras = (count: number) => key(Object.fromEntries(Array.from({ length: count }, (_, index) => [`f${index}`, 1])));
    assert.equal(parseRuntimeEs256Jwks({ keys: [keyWithExtras(JWKS_MAX_KEY_FIELDS - 6)] }).length, 1);
    const wideKey = keyWithExtras(JWKS_MAX_KEY_FIELDS - 5);
    for (const candidate of [
        "key", new (class {})(), wideKey,
        key({ kty: "RSA" }), key({ crv: "P-384" }), key({ alg: "RS256" }), key({ use: "enc" }),
        key({ kid: "" }), key({ kid: 1 }), key({ kid: "k".repeat(129) }),
        key({ x: "A".repeat(42) }), key({ y: "A".repeat(44) }), key({ x: `${"A".repeat(42)}=` }), key({ y: 5 })
    ]) {
        assert.throws(() => parseRuntimeEs256Jwks({ keys: [candidate] }), { message: INVALID_KEY });
    }
    assert.throws(() => parseRuntimeEs256Jwks({ keys: [key(), key()] }), { message: INVALID_KEY });
});

test("isExactLoopbackHostname matches the four exact loopback spellings", () => {
    for (const host of ["localhost", "127.0.0.1", "::1", "[::1]"]) assert.equal(isExactLoopbackHostname(host), true);
    for (const host of ["LOCALHOST", "localhost.", "app.localhost", "127.0.0.2", "0.0.0.0", "::ffff:127.0.0.1", ""]) {
        assert.equal(isExactLoopbackHostname(host), false);
    }
});

test("errorMessage and isEnoent", () => {
    assert.equal(errorMessage(new Error("x")), "x");
    assert.equal(errorMessage("plain"), "plain");
    assert.equal(errorMessage({}), "[object Object]");
    assert.equal(errorMessage(undefined), "undefined");
    let missing: unknown;
    try {
        readFileSync(join(tempRoot, "does-not-exist"));
    }
    catch (error) {
        missing = error;
    }
    assert.equal(isEnoent(missing), true);
    assert.equal(isEnoent({ code: "ENOENT" }), true);
    for (const value of [null, undefined, "ENOENT", { code: "EACCES" }, new Error("ENOENT")]) assert.equal(isEnoent(value), false);
});

test("inspect system paths", () => {
    assert.deepEqual(INSPECT_SYSTEM_PATHS, [
        "/__nook/db", "/__nook/db/export", "/__nook/db/tables", "/__nook/logs",
        "/__nook/manifest", "/__nook/storage", "/__nook/usage", "/__nook/url"
    ]);
    for (const path of INSPECT_SYSTEM_PATHS) assert.equal(isInspectSystemPath(path), true);
    for (const path of ["/__nook/db/", "/__nook/access/status", "/__nook", "/__NOOK/db"]) assert.equal(isInspectSystemPath(path), false);
});

test("dayWindowStart is the UTC midnight of the given day", () => {
    assert.equal(dayWindowStart(new Date("2026-03-04T23:59:59.999Z")), "2026-03-04T00:00:00.000Z");
    assert.equal(dayWindowStart(new Date("2026-03-05T00:00:00.000Z")), "2026-03-05T00:00:00.000Z");
    assert.match(dayWindowStart(), /^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/);
});

test("DailyUsageCounter counts per bucket and per UTC day", (context) => {
    context.mock.timers.enable({ apis: ["Date"], now: new Date("2026-03-04T23:59:59.000Z") });
    const counter = new DailyUsageCounter();
    assert.deepEqual(counter.increment("requests"), { bucket: "requests", count: 1, windowStart: "2026-03-04T00:00:00.000Z" });
    assert.deepEqual(counter.increment("requests"), { bucket: "requests", count: 2, windowStart: "2026-03-04T00:00:00.000Z" });
    assert.deepEqual(counter.increment("mutations"), { bucket: "mutations", count: 1, windowStart: "2026-03-04T00:00:00.000Z" });
    context.mock.timers.tick(2000);
    assert.deepEqual(counter.increment("requests"), { bucket: "requests", count: 1, windowStart: "2026-03-05T00:00:00.000Z" });
    assert.deepEqual(counter.snapshot(), [
        { bucket: "requests", count: 2, windowStart: "2026-03-04T00:00:00.000Z" },
        { bucket: "mutations", count: 1, windowStart: "2026-03-04T00:00:00.000Z" },
        { bucket: "requests", count: 1, windowStart: "2026-03-05T00:00:00.000Z" }
    ]);
    assert.deepEqual(new DailyUsageCounter().snapshot(), []);
});
