/** The one JSON-record type the SDK and host share. */
export type JsonRecord = Record<string, unknown>;
/** Any value that round-trips through `JSON.stringify`/`JSON.parse`. */
export type JsonValue = null | boolean | number | string | JsonValue[] | {
    [key: string]: JsonValue;
};
/**
 * Maximum nesting depth permitted when serializing/validating JSON-shaped
 * values. Both the serializer and the IR/value validators share this bound so a
 * value that stable-stringifies also passes validation.
 */
export const MAX_STABLE_JSON_DEPTH = 100;
/**
 * True for objects whose prototype is exactly `Object.prototype` (i.e. plain
 * data objects, not class instances, arrays, or `null`). This is the predicate
 * the IR producers/consumers use to decide whether to recurse into a record.
 */
export function isPlainObject(value: unknown): value is JsonRecord {
    return (Boolean(value) && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype);
}
function stringify(value: unknown, depth: number, ancestors: Set<unknown>): string | undefined {
    if (depth > MAX_STABLE_JSON_DEPTH) {
        throw new Error(`Value exceeds the maximum JSON nesting depth of ${MAX_STABLE_JSON_DEPTH}.`);
    }
    if (value === undefined) {
        return undefined;
    }
    if (value === null || typeof value !== "object") {
        return JSON.stringify(value);
    }
    if (ancestors.has(value)) {
        throw new Error("Value contains a circular JSON reference.");
    }
    ancestors.add(value);
    try {
        if (Array.isArray(value)) {
            return `[${value.map((item) => stringify(item, depth + 1, ancestors) ?? "null").join(",")}]`;
        }
        return `{${Object.entries(value)
            .filter(([, entry]) => entry !== undefined)
            .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
            .map(([key, entry]) => `${JSON.stringify(key)}:${stringify(entry, depth + 1, ancestors) ?? "null"}`)
            .join(",")}}`;
    }
    finally {
        ancestors.delete(value);
    }
}
/**
 * Deterministic JSON serialization: object keys are sorted, `undefined` entries
 * are dropped (objects) or coerced to `null` (arrays), and both circular
 * references and excessive nesting throw. Returns `undefined` only when the
 * top-level value is itself `undefined`.
 */
export function stableStringify(value: unknown): string | undefined {
    return stringify(value, 0, new Set());
}
/**
 * Structured clone via the NATIVE JSON round-trip — `JSON.parse(JSON.stringify(x))`.
 *
 * History: this started as plain `JSON.parse(JSON.stringify(x))`, then grew a
 * hand-rolled walker to add a circular/depth guard. Reimplementing
 * `JSON.stringify` faithfully proved a footgun — the walker diverged from native
 * on `toJSON(key)`, boxed primitives (`new Number(5)` -> `5`), `BigInt` (native
 * throws), own `__proto__` properties (native keeps them as DATA via parse-time
 * define, assignment loses them through the prototype setter), and array-length
 * snapshotting (native snapshots; a `for..of` walker can be driven into unbounded
 * traversal by a `toJSON` that grows the array). So we delegate to native, which
 * gets all of that exactly right and invokes `toJSON` exactly once.
 *
 * Two customisations layered on top of native, neither of which calls `toJSON`:
 *  - a `replacer` enforces the shared {@link MAX_STABLE_JSON_DEPTH} limit so deep
 *    inputs throw the SAME deterministic error as {@link stableStringify} instead
 *    of an eventual `RangeError`. It sees post-`toJSON` values (native applies
 *    `toJSON` before the replacer), so depth is measured on the serialized graph
 *    while `toJSON` is still invoked exactly once.
 *  - native's circular `TypeError` is normalised to {@link stableStringify}'s
 *    message. We match native's EXACT prefix ("Converting circular structure to
 *    JSON") rather than any "circular"/"cyclic" substring, so a user `toJSON`
 *    that throws its own `TypeError("...cyclic...")` is propagated unchanged.
 *
 * One intentional deviation from native: a value that serializes to `undefined`
 * (a top-level `undefined`, function, or symbol) clones to `null` rather than
 * `JSON.parse` throwing on `"undefined"`. A stray non-serializable value should
 * degrade to `null`, not crash the handler. (A `BigInt` still throws, as native
 * does — it is a programming error, not stray JSON data.)
 */
export function cloneJson<T>(value: T): T {
    // Holder stack used to derive nesting depth inside the replacer: `this` is the
    // object holding the current key, so unwinding to it gives the ancestor chain.
    const holders: unknown[] = [];
    let serialized: string | undefined;
    try {
        serialized = JSON.stringify(value, function depthGuard(this: unknown, _key: string, val: unknown) {
            while (holders.length > 0 && holders[holders.length - 1] !== this) {
                holders.pop();
            }
            if (holders.length > MAX_STABLE_JSON_DEPTH) {
                throw new Error(`Value exceeds the maximum JSON nesting depth of ${MAX_STABLE_JSON_DEPTH}.`);
            }
            if (val !== null && typeof val === "object") {
                holders.push(val);
            }
            return val;
        });
    }
    catch (error) {
        if (error instanceof TypeError && error.message.startsWith("Converting circular structure to JSON")) {
            throw new Error("Value contains a circular JSON reference.");
        }
        throw error;
    }
    return JSON.parse(serialized ?? "null");
}
/** UTF-8 byte length of canonical JSON, including JSON string delimiters. */
export function stableJsonByteLength(value: unknown): number {
    return new TextEncoder().encode(stableStringify(value) ?? "null").length;
}
