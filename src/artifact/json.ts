// JSON-record probing helpers shared by the artifact builder and validator.
import { isPlainObject, type JsonRecord } from "../_core/index.js";
export { isPlainObject };
/** A plain-object view of an untrusted JSON value, or an empty record when it is not one. */
export function rec(value: unknown): JsonRecord {
    return isPlainObject(value) ? value : {};
}
