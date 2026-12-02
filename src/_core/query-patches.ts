import type { JsonValue } from "./json.js";
export const QUERY_PATCH_MAX_OPERATIONS = 128;
export const QUERY_PATCH_MAX_BYTES: number = 16 * 1024;
export const QUERY_PATCH_MAX_DEPTH = 32;
export const QUERY_PATCH_MAX_VALUE_BYTES: number = 1024 * 1024;
export const QUERY_PATCH_MAX_VALUE_NODES = 32_768;
// Core also loads on the server. Do not require browser globals at import.
let encoder: TextEncoder | undefined;
function isSafePathKey(key: string): boolean {
    return key !== "__proto__" && key !== "prototype" && key !== "constructor";
}
function isRecord(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== "object" || Array.isArray(value))
        return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}
function isSequence(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
/** Each subscribe request has its own delivery stream, including after recovery. */
export type QueryVersion = {
    requestId: number;
    stream: string;
    sequence: number;
};
export type QueryPatchPath = readonly (string | number)[];
export type QueryPatchOperation = {
    op: "set";
    path: QueryPatchPath;
    value: JsonValue;
} | {
    op: "remove";
    path: QueryPatchPath;
} | {
    op: "splice";
    path: QueryPatchPath;
    index: number;
    deleteCount: number;
    items: JsonValue[];
};
export function isQueryVersion(value: unknown): value is QueryVersion {
    try {
        if (!isRecord(value))
            return false;
        const descriptors = Object.getOwnPropertyDescriptors(value);
        if (Object.keys(descriptors).length !== 3 || Reflect.ownKeys(value).length !== 3)
            return false;
        const requestId = descriptors.requestId?.value;
        const sequence = descriptors.sequence?.value;
        const stream = descriptors.stream?.value;
        return isSequence(requestId) && isSequence(sequence) &&
            typeof stream === "string" && stream.length > 0 && stream.length <= 128;
    }
    catch {
        return false;
    }
}
/** Check the serialized shape without calling getters, toJSON, or inherited methods. */
function checkedJson(value: unknown, maxBytes: number): { value: JsonValue; json: string } | null {
    let nodes = QUERY_PATCH_MAX_VALUE_NODES;
    let characters = maxBytes;
    const ancestors = new Set();
    function visit(item: unknown, depth: number): boolean {
        if (--nodes < 0 || --characters < 0 || depth > QUERY_PATCH_MAX_DEPTH)
            return false;
        if (item === null || typeof item === "boolean")
            return true;
        if (typeof item === "number")
            return Number.isFinite(item);
        if (typeof item === "string") {
            characters -= item.length;
            return characters >= 0;
        }
        if (typeof item !== "object" || ancestors.has(item))
            return false;
        if (!Array.isArray(item) && !isRecord(item))
            return false;
        if (Array.isArray(item) && Object.getPrototypeOf(item) !== Array.prototype)
            return false;
        if (Array.isArray(item) && item.length > nodes)
            return false;
        for (let owner = item; owner !== null; owner = Object.getPrototypeOf(owner)) {
            const toJSON = Object.getOwnPropertyDescriptor(owner, "toJSON");
            if (!toJSON)
                continue;
            if (!("value" in toJSON) || typeof toJSON.value === "function")
                return false;
            break;
        }
        ancestors.add(item);
        const keys = Reflect.ownKeys(item);
        if (keys.length > nodes + 1)
            return false;
        if (Array.isArray(item)) {
            if (keys.length !== item.length + 1)
                return false;
            for (let index = 0; index < item.length; index += 1) {
                const descriptor = Object.getOwnPropertyDescriptor(item, index);
                if (!descriptor?.enumerable || !("value" in descriptor) || !visit(descriptor.value, depth + 1)) {
                    return false;
                }
            }
        }
        else {
            for (const key of keys) {
                if (typeof key !== "string" || (characters -= key.length) < 0)
                    return false;
                const descriptor = Object.getOwnPropertyDescriptor(item, key);
                if (!descriptor?.enumerable || !("value" in descriptor) || !visit(descriptor.value, depth + 1)) {
                    return false;
                }
            }
        }
        ancestors.delete(item);
        return true;
    }
    try {
        if (!visit(value, 0))
            return null;
        const json = JSON.stringify(value);
        if (json === undefined || json.length > maxBytes || (encoder ??= new TextEncoder()).encode(json).length > maxBytes)
            return null;
        return { value: value as JsonValue, json };
    }
    catch {
        return null;
    }
}
function equal(left: JsonValue, right: JsonValue): boolean {
    if (left === right)
        return true;
    if (left === null || right === null || typeof left !== "object" || typeof right !== "object")
        return false;
    if (Array.isArray(left)) {
        return Array.isArray(right) && left.length === right.length && left.every((value, index) => equal(value, right[index]));
    }
    if (Array.isArray(right))
        return false;
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && equal(left[key], right[key]));
}
/** Null requires a full snapshot. The caller compares patch and snapshot frame sizes. */
export function diffQueryValues(previous: unknown, next: unknown): QueryPatchOperation[] | null {
    const before = checkedJson(previous, QUERY_PATCH_MAX_VALUE_BYTES);
    const after = checkedJson(next, QUERY_PATCH_MAX_VALUE_BYTES);
    if (!before || !after)
        return null;
    const operations: QueryPatchOperation[] = [];
    function add(operation: QueryPatchOperation): boolean {
        if (operations.length >= QUERY_PATCH_MAX_OPERATIONS)
            return false;
        operations.push(operation);
        return true;
    }
    function diff(left: JsonValue, right: JsonValue, path: QueryPatchPath): boolean {
        if (left === right)
            return true;
        if (left !== null && right !== null && typeof left === "object" && typeof right === "object") {
            if (Array.isArray(left) && Array.isArray(right)) {
                if (left.length === right.length) {
                    return left.every((value, index) => diff(value, right[index], [...path, index]));
                }
                let prefix = 0;
                let suffix = 0;
                while (prefix < left.length && prefix < right.length && equal(left[prefix], right[prefix]))
                    prefix += 1;
                while (suffix < left.length - prefix && suffix < right.length - prefix &&
                    equal(left[left.length - suffix - 1], right[right.length - suffix - 1]))
                    suffix += 1;
                return add({ op: "splice", path, index: prefix, deleteCount: left.length - prefix - suffix, items: right.slice(prefix, right.length - suffix) });
            }
            if (!Array.isArray(left) && !Array.isArray(right)) {
                for (const key of Object.keys(left)) {
                    if (!Object.hasOwn(right, key)) {
                        if (!isSafePathKey(key) || !add({ op: "remove", path: [...path, key] }))
                            return false;
                    }
                }
                for (const key of Object.keys(right)) {
                    if (!isSafePathKey(key)) {
                        if (!Object.hasOwn(left, key) || !equal(left[key], right[key]))
                            return false;
                    }
                    else if (Object.hasOwn(left, key)) {
                        if (!diff(left[key], right[key], [...path, key]))
                            return false;
                    }
                    else if (!add({ op: "set", path: [...path, key], value: right[key] }))
                        return false;
                }
                return true;
            }
        }
        return add({ op: "set", path, value: right });
    }
    if (!diff(before.value, after.value, []))
        return null;
    const serialized = checkedJson(operations, QUERY_PATCH_MAX_BYTES);
    // The returned values do not share objects with either input.
    return serialized ? JSON.parse(serialized.json) : null;
}
function isPath(value: unknown): value is QueryPatchPath {
    return Array.isArray(value) && value.length <= QUERY_PATCH_MAX_DEPTH && value.every((segment) => typeof segment === "string" ? isSafePathKey(segment) : isSequence(segment));
}
function isOperation(value: unknown): value is QueryPatchOperation {
    if (!isRecord(value) || !isPath(value.path))
        return false;
    const keys = Object.keys(value);
    switch (value.op) {
        case "set": return keys.length === 3 && Object.hasOwn(value, "value");
        case "remove": return keys.length === 2 && value.path.length > 0;
        case "splice": return keys.length === 5 && isSequence(value.index) && isSequence(value.deleteCount) && Array.isArray(value.items);
        default: return false;
    }
}
function child(value: JsonValue, segment: string | number): JsonValue | undefined {
    if (Array.isArray(value)) {
        return typeof segment === "number" && segment < value.length ? value[segment] : undefined;
    }
    return value !== null && typeof value === "object" && typeof segment === "string" && Object.hasOwn(value, segment)
        ? value[segment] : undefined;
}
/** Reject an invalid patch atomically. Never change the cached value or the operations. */
export function applyQueryPatch(previous: unknown, operations: unknown): {
    ok: true;
    value: JsonValue;
} | {
    ok: false;
} {
    if (!Array.isArray(operations) || operations.length > QUERY_PATCH_MAX_OPERATIONS)
        return { ok: false };
    const before = checkedJson(previous, QUERY_PATCH_MAX_VALUE_BYTES);
    const serialized = checkedJson(operations, QUERY_PATCH_MAX_BYTES);
    if (!before || !serialized)
        return { ok: false };
    const checkedOperations: unknown[] = JSON.parse(serialized.json);
    if (!checkedOperations.every(isOperation))
        return { ok: false };
    let result: JsonValue = JSON.parse(before.json);
    for (const operation of checkedOperations) {
        if (operation.op === "set" && operation.path.length === 0) {
            result = operation.value;
            continue;
        }
        let target: JsonValue | undefined = result;
        const parents = operation.op === "splice" ? operation.path : operation.path.slice(0, -1);
        for (const segment of parents) {
            target = child(target, segment);
            if (target === undefined)
                return { ok: false };
        }
        if (operation.op === "splice") {
            if (!Array.isArray(target) || operation.index > target.length || operation.deleteCount > target.length - operation.index)
                return { ok: false };
            target.splice(operation.index, operation.deleteCount, ...operation.items);
            continue;
        }
        const segment = operation.path.at(-1);
        if (Array.isArray(target)) {
            if (operation.op !== "set" || typeof segment !== "number" || segment >= target.length)
                return { ok: false };
            target[segment] = operation.value;
        }
        else if (target !== null && typeof target === "object" && typeof segment === "string") {
            if (operation.op === "remove") {
                if (!Object.hasOwn(target, segment))
                    return { ok: false };
                delete target[segment];
            }
            else {
                Object.defineProperty(target, segment, { configurable: true, enumerable: true, writable: true, value: operation.value });
            }
        }
        else
            return { ok: false };
    }
    return checkedJson(result, QUERY_PATCH_MAX_VALUE_BYTES) ? { ok: true, value: result } : { ok: false };
}
