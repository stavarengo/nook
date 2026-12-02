import { INDEX_CODEC_VERSION, MAX_INDEX_KEY_BYTES, type ScalarValue } from "./schema.js";
// Byte layout of one index key: `[INDEX_CODEC_VERSION, value..., value...]`.
// Each value starts with a tag byte. Tags are ordered so that within one field
// position an absent optional value sorts before every present value. A field
// has one kind, so the relative order of the boolean, string, and number tags
// never matters in practice.
//
// Keys are compared as unsigned bytes and never decoded, which is why adding
// the absent and number tags did not need a new codec version.
const TAG_ABSENT = 0x01;
const TAG_FALSE = 0x10;
const TAG_TRUE = 0x11;
const TAG_STRING = 0x20;
const TAG_NUMBER = 0x30;
const ESCAPE = 0x00;
const ESCAPED_ZERO = 0xff;
const TERMINATOR = 0x00;
function utf8(value: string): Uint8Array {
    return new TextEncoder().encode(value);
}
function encodeString(value: string): number[] {
    const bytes = [TAG_STRING];
    for (const byte of utf8(value)) {
        if (byte === ESCAPE) {
            bytes.push(ESCAPE, ESCAPED_ZERO);
        }
        else {
            bytes.push(byte);
        }
    }
    bytes.push(ESCAPE, TERMINATOR);
    return bytes;
}
// Order-preserving float64 encoding: 8 big-endian IEEE 754 bytes with the sign
// bit flipped for non-negative values and every bit flipped for negative
// values. Unsigned byte comparison then matches numeric comparison. `-0` is
// stored as `+0` so the two compare equal, as they do in JavaScript. NaN and
// Infinity are rejected before encoding by `validateScalar`.
function encodeNumber(value: number): number[] {
    if (!Number.isFinite(value)) {
        throw new Error("Index keys cannot contain NaN or Infinity.");
    }
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, value === 0 ? 0 : value, false);
    const high = view.getUint32(0, false);
    const low = view.getUint32(4, false);
    const negative = (high & 0x80000000) !== 0;
    const flippedHigh = negative ? ~high >>> 0 : (high ^ 0x80000000) >>> 0;
    const flippedLow = negative ? ~low >>> 0 : low;
    view.setUint32(0, flippedHigh, false);
    view.setUint32(4, flippedLow, false);
    return [TAG_NUMBER, ...new Uint8Array(view.buffer)];
}
// `undefined` is an absent optional field. It sorts before every present value.
export function encodeIndexTuple(values: Array<ScalarValue | undefined>, maxBytes: number = MAX_INDEX_KEY_BYTES): Uint8Array {
    const bytes = [INDEX_CODEC_VERSION];
    for (const value of values) {
        if (value === undefined) {
            bytes.push(TAG_ABSENT);
        }
        else if (value === false) {
            bytes.push(TAG_FALSE);
        }
        else if (value === true) {
            bytes.push(TAG_TRUE);
        }
        else if (typeof value === "string") {
            bytes.push(...encodeString(value));
        }
        else if (typeof value === "number") {
            bytes.push(...encodeNumber(value));
        }
        else {
            throw new Error(`Index codec v${INDEX_CODEC_VERSION} only supports string, boolean, and number values.`);
        }
    }
    if (bytes.length > maxBytes) {
        throw new Error(`Encoded index key exceeds ${maxBytes} bytes.`);
    }
    return Uint8Array.from(bytes);
}
export function compareIndexKeys(left: Uint8Array, right: Uint8Array): number {
    const length = Math.min(left.length, right.length);
    for (let index = 0; index < length; index += 1) {
        if (left[index] !== right[index]) {
            return left[index] < right[index] ? -1 : 1;
        }
    }
    return left.length === right.length ? 0 : left.length < right.length ? -1 : 1;
}
export function prefixUpperBound(prefix: Uint8Array): Uint8Array | null {
    const result = Uint8Array.from(prefix);
    for (let index = result.length - 1; index >= 0; index -= 1) {
        if (result[index] !== 0xff) {
            result[index] += 1;
            return result.slice(0, index + 1);
        }
    }
    return null;
}
export function indexKeyToBase64(key: Uint8Array): string {
    return Buffer.from(key).toString("base64url");
}
export function indexKeyFromBase64(value: string): Uint8Array {
    return Uint8Array.from(Buffer.from(value, "base64url"));
}
