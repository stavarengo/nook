// Automatic optimistic updates. On when the server offers them in its first
// `auth.result`; `createClient({ optimistic: false })` turns them off for the
// page.
//
// The server describes two things by static analysis, never by sending rows:
// - a view: a query whose result is exactly the rows of one indexed read;
// - a write program: what a simple mutation writes, as a function of its
//   arguments, `ctx.auth`, and rows read by ID.
// When the app calls a mutation, the client runs its write program over the
// rows its views show, and every affected view shows the result at once.
//
// Reconciliation is exact, with no timers:
// - A predicted call runs on the server alone (the transport holds other writes).
// - A mutation the client cannot predict hides every later prediction until
//   its ack, because their writes come after its unknown ones.
// - The server acks it only after it sent this connection's changed query
//   results (`ackAfterRefresh`). Server values that arrive while the call runs
//   are held, and the ack applies them and drops the prediction in one step.
// - Every change rebuilds what the views show: the server values, then each
//   pending program run again, in call order, over those values.
// - A predicted new row has a temporary id. The server picks the real id, and
//   the client learns it only when the mutation's shape fixes that its result
//   is that row (`returnedInsert`). A later call that names the temporary id
//   is sent with the real one, or not sent at all. A guard cannot read a
//   temporary id or a predicted timestamp, because the server's differ.
import { OPTIMISTIC_AUTH_FIELDS, OPTIMISTIC_VERSION, type OptimisticView, type WriteExpression, type WriteField, type WriteLimits, type WriteProgram, type WriteStep } from "../_core/index.js";
import { compareIndexKeys, encodeIndexTuple } from "../database/index-key.js";
/** Thrown inside a prediction when the client cannot know the server's result. */
class Unpredictable extends Error {
}
/** Thrown by `return` to end the program early. */
class EarlyReturn extends Error {
}
function unpredictable(): never {
    throw new Unpredictable();
}
function isRow(value: unknown): value is Row {
    return value !== null && typeof value === "object" && !Array.isArray(value) && typeof (value as Row).id === "string";
}
function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
/** A row after a patch. An `undefined` field is cleared, as the server's `applyPatch` does. */
function withPatch(row: Row, patch: Record<string, unknown>, updatedAt: string): Row {
    const next: Row = { ...row, updatedAt };
    for (const [key, value] of Object.entries(patch)) {
        if (value === undefined)
            delete next[key];
        else
            next[key] = value;
    }
    return next;
}
type Scalar = string | number | boolean | null | undefined;
function isScalar(value: unknown): value is Scalar {
    return value === null || value === undefined || typeof value === "string" || typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value));
}

/** The server's index codec, so the client sorts and filters exactly as the server does. */
function indexKey(values: unknown[]): Uint8Array {
    // Stored rows have no null field. An absent optional field sorts first.
    const scalars = values.map((value) => value === null ? undefined : value);
    if (!scalars.every(isScalar))
        return unpredictable();
    try {
        return encodeIndexTuple(scalars as Parameters<typeof encodeIndexTuple>[0]);
    }
    catch {
        return unpredictable();
    }
}
function inRange(view: Extract<OptimisticView, { kind: "range" }>, row: Row): boolean {
    return view.clauses.every(({ field, op, value }) => {
        // As in the server's `canonicalBounds`: a bound only matches a present value.
        if (op !== "eq" && (row[field] === undefined || row[field] === null))
            return false;
        const order = compareIndexKeys(indexKey([row[field]]), indexKey([value]));
        return op === "eq" ? order === 0 : op === "gt" ? order > 0 : op === "gte" ? order >= 0 : op === "lt" ? order < 0 : order <= 0;
    });
}
type Row = {
    [key: string]: unknown;
    id: string;
};
/** A row the client shows. Undefined: it shows no copy. Null: its copies disagree, or a `get` view shows it deleted. */
type ReadRow = (table: string, id: string) => Row | null | undefined;
/** One predicted row write. Updates keep the patch, so they apply to any base. */
export type PredictedWrite = {
    kind: "insert";
    table: string;
    row: Row;
} | {
    kind: "update";
    table: string;
    id: string;
    patch: Record<string, unknown>;
    updatedAt: string;
} | {
    kind: "delete";
    table: string;
    id: string;
};
/**
 * Applies predicted writes to one server value of a view. Returns the server
 * value unchanged when the prediction would need a row the client does not
 * have, such as the next row of a full `take()` page.
 */
export function applyPredictedWrites(view: OptimisticView, value: unknown, writes: readonly PredictedWrite[], readRow: ReadRow): unknown {
    const relevant = writes.filter((write) => write.table === view.table);
    if (relevant.length === 0)
        return value;
    try {
        if (view.kind === "get") {
            let row = isRow(value) ? value : null;
            for (const write of relevant) {
                if (write.kind === "insert") {
                    if (write.row.id === view.id)
                        row = write.row;
                    continue;
                }
                if (write.id !== view.id)
                    continue;
                row = write.kind === "delete" ? null : row ? withPatch(row, write.patch, write.updatedAt) : row;
            }
            return row;
        }
        const direction = view.order === "desc" ? -1 : 1;
        const compare = (left: Row, right: Row) => compareIndexKeys(indexKey(view.sortFields.map((field) => left[field])), indexKey(view.sortFields.map((field) => right[field]))) * direction;
        const rows = Array.isArray(value) ? value.filter(isRow) : isRow(value) ? [value] : [];
        // A full limited page hides the rows after its last one. The client does
        // not know them, so a row cannot leave the page or move past its end.
        const pageSize = view.first ? 1 : view.limit;
        const last = pageSize !== undefined && rows.length >= pageSize ? rows[rows.length - 1] : undefined;
        for (const write of relevant) {
            const id = write.kind === "insert" ? write.row.id : write.id;
            const index = rows.findIndex((row) => row.id === id);
            const before = index >= 0 ? rows[index] : undefined;
            if (index >= 0)
                rows.splice(index, 1);
            const after = write.kind === "insert" ? write.row
                : write.kind === "update" ? (() => {
                    const base = before ?? readRow(view.table, write.id);
                    return base ? withPatch(base, write.patch, write.updatedAt) : undefined;
                })()
                    : undefined;
            const stays = after !== undefined && inRange(view, after);
            if (last && (stays ? compare(after, last) > 0 : before !== undefined))
                return value;
            if (stays)
                rows.push(after);
        }
        rows.sort(compare);
        if (view.first)
            return rows[0] ?? null;
        return view.limit !== undefined ? rows.slice(0, view.limit) : rows;
    }
    catch (error) {
        if (error instanceof Unpredictable)
            return value;
        throw error;
    }
}

/** Auth fields the client knows exactly as the server's `ctx.auth` does. */
const AUTH_FIELDS = new Set(OPTIMISTIC_AUTH_FIELDS);
/** Evaluation steps one program run may take, so a big loop cannot freeze the page. */
const MAX_STEPS = 10_000;
const utf8 = new TextEncoder();
const LIMIT_NAMES: (keyof WriteLimits)[] = ["maxBytesRead", "maxDirectGets", "maxIndexKeyBytes", "maxRowsRead", "maxRowsReturned", "maxValueBytes", "maxWrites"];
const STRING_METHODS = new Set(["trim", "toLowerCase", "toUpperCase", "startsWith", "endsWith"]);
/** How many arguments each method may take, as the server lowers them. */
const METHOD_ARITY = {
    trim: [0, 0], toLowerCase: [0, 0], toUpperCase: [0, 0], slice: [0, 2], includes: [1, 1], startsWith: [1, 1], endsWith: [1, 1]
};
const METADATA = new Set(["id", "createdAt", "updatedAt"]);
/** The server's `validateDatabaseString`: no NUL and no unpaired UTF-16 surrogate. */
function validString(value: string): boolean {
    for (let index = 0; index < value.length; index += 1) {
        const unit = value.charCodeAt(index);
        if (unit === 0 || (unit >= 0xdc00 && unit <= 0xdfff))
            return false;
        if (unit >= 0xd800 && unit <= 0xdbff) {
            const next = value.charCodeAt(index + 1);
            if (!(next >= 0xdc00 && next <= 0xdfff))
                return false;
            index += 1;
        }
    }
    return true;
}
/** The server's `validateScalar` and value size limit, for one present value. */
function validScalar(field: WriteField, value: unknown, maxValueBytes: number): boolean {
    if (field.kind === "number")
        return typeof value === "number" && Number.isFinite(value);
    if (field.kind === "boolean")
        return typeof value === "boolean";
    return typeof value === "string" && validString(value) && (field.kind !== "userId" || value.length > 0) &&
        (value.length * 3 <= maxValueBytes || utf8.encode(value).length <= maxValueBytes);
}
/**
 * The server's `validateInsert` and `validatePatch`: the stored fields of an
 * insert, or the fields a patch sets (`undefined` clears one). A value the
 * server would reject gives no prediction, so the page never shows it.
 */
function validatedFields(fields: Record<string, WriteField>, value: Record<string, unknown>, insert: boolean, maxValueBytes: number): Record<string, unknown> {
    for (const key of Object.keys(value)) {
        if (METADATA.has(key) || !Object.hasOwn(fields, key))
            unpredictable();
    }
    const out: Record<string, unknown> = {};
    for (const [name, field] of Object.entries(fields)) {
        if (!insert && !Object.hasOwn(value, name))
            continue;
        const raw = value[name];
        // `null` clears an optional field. For any other field it is a wrong type.
        const supplied = raw === null && field.optional ? undefined : raw;
        const resolved = supplied === undefined ? field.defaultValue : supplied;
        if (resolved === undefined ? !field.optional : !validScalar(field, resolved, maxValueBytes))
            unpredictable();
        if (resolved !== undefined || !insert)
            out[name] = resolved;
    }
    return out;
}
/**
 * What a predicted value stands for when the server picks the real one: a new
 * row's id, or a write's timestamp. Undefined for any other value.
 */
export type Generated = (value: unknown) => "id" | "time" | undefined;
/**
 * Runs a write program with the caller's arguments and auth. Returns the
 * predicted writes, or `null` when the server would throw, a read row is not
 * on this client, or a value has a shape the client cannot evaluate exactly.
 * The server then decides alone. `insertId(k, step)` is the id of the k-th insert.
 *
 * A temporary id may be stored or compared with `===` (a new id equals no
 * other), but any other use, or any use of a predicted timestamp, gives no
 * prediction. `generated` finds them; by default, those of this run.
 */
export function runWriteProgram(program: WriteProgram, args: readonly unknown[], auth: Record<string, unknown>, readRow: ReadRow, stamp: string, insertId: (index: number, step: WriteStep) => string | undefined, generated?: Generated): PredictedWrite[] | null {
    if (program.version !== OPTIMISTIC_VERSION || !Array.isArray(program.steps))
        return null;
    // The app's budgets. A call past one gives no prediction, because the server would reject it.
    const limits = program.limits;
    if (!isRecord(limits) || !LIMIT_NAMES.every((name) => typeof limits[name] === "number" && limits[name] >= 0))
        return null;
    const made = new Set<unknown>();
    const kind: Generated = generated ?? ((candidate) => made.has(candidate) ? "id" : stamp !== "" && candidate === stamp ? "time" : undefined);
    /** Throws for a value the server picks, unless `ids` allows a temporary id. */
    const known = (candidate: unknown, ids = false) => {
        const found = kind(candidate);
        if (found === "time" || (found === "id" && !ids))
            unpredictable();
    };
    const variables = new Map<string, unknown>();
    // Rows this program wrote, so a later read in the same call sees them.
    const written = new Map<string, Row | null>();
    const writes: PredictedWrite[] = [];
    let steps = 0;
    let inserts = 0;
    let directGets = 0;
    let rowsRead = 0;
    let rowsReturned = 0;
    let bytesRead = 0;
    const tick = () => {
        if (++steps > MAX_STEPS)
            unpredictable();
    };
    const record = (write: PredictedWrite) => {
        if (writes.length >= limits.maxWrites)
            unpredictable();
        writes.push(write);
    };
    const read = (table: string, id: unknown): Row | null | undefined => {
        if (typeof id !== "string")
            return unpredictable();
        const local = written.get(`${table}\0${id}`);
        return local === undefined ? readRow(table, id) : local ?? undefined;
    };
    // As the server charges a row that `get` or `update` reads.
    const charge = (row: Row) => {
        rowsRead += 1;
        bytesRead += utf8.encode(JSON.stringify(row)).length;
        if (rowsRead > limits.maxRowsRead || bytesRead > limits.maxBytesRead)
            unpredictable();
    };
    // As `indexEntries`: every index key of the stored row must fit.
    const checkIndexes = (indexes: string[][], row: Row) => {
        if (!Array.isArray(indexes))
            return unpredictable();
        for (const fields of indexes) {
            if (!Array.isArray(fields))
                unpredictable();
            const values = fields.map((field) => typeof field === "string" ? row[field] : unpredictable());
            if (!values.every(isScalar))
                unpredictable();
            try {
                encodeIndexTuple(values.map((value) => value ?? undefined), limits.maxIndexKeyBytes);
            }
            catch {
                unpredictable();
            }
        }
    };
    const scalarRecord = (raw: unknown): Record<string, Scalar> => {
        if (!isRecord(raw) || !Object.values(raw).every(isScalar))
            return unpredictable();
        return raw as Record<string, Scalar>;
    };
    const value = (expression: WriteExpression | undefined): unknown => {
        tick();
        switch (expression?.kind) {
            case "literal": return expression.value;
            case "argument": return args[expression.index];
            case "variable": return variables.has(expression.name) ? variables.get(expression.name) : unpredictable();
            case "auth": return AUTH_FIELDS.has(expression.property) ? auth[expression.property] : unpredictable();
            case "member": {
                const target = value(expression.object);
                if (target === null || target === undefined)
                    return expression.optional ? undefined : unpredictable();
                known(target);
                const property = value(expression.property);
                known(property);
                if (typeof property !== "string" && typeof property !== "number")
                    return unpredictable();
                if (typeof target === "string" || Array.isArray(target)) {
                    if (property === "length")
                        return target.length;
                    return typeof property === "number" && Number.isInteger(property) ? target[property] : unpredictable();
                }
                if (typeof target !== "object")
                    return unpredictable();
                if (Object.hasOwn(target, property))
                    return (target as Record<string | number, unknown>)[property];
                // The server sees inherited properties such as `constructor`. Do not guess them.
                return property in target ? unpredictable() : undefined;
            }
            case "object": {
                const object: Record<string, unknown> = {};
                for (const entry of expression.entries)
                    object[entry.key] = value(entry.value);
                return object;
            }
            case "not": return !value(expression.value);
            case "binary": {
                const left = value(expression.left);
                const right = value(expression.right);
                // Objects compare by identity on the server, and rows there are separate objects.
                if (!isScalar(left) || !isScalar(right))
                    return unpredictable();
                const equality = expression.operator === "===" || expression.operator === "!==";
                known(left, equality);
                known(right, equality);
                switch (expression.operator) {
                    case "===": return left === right;
                    case "!==": return left !== right;
                    case "+":
                        if ((typeof left === "number" || typeof left === "string") && (typeof right === "number" || typeof right === "string")) {
                            return (left as string) + right;
                        }
                        return unpredictable();
                    case "-":
                    case "*":
                        if (typeof left !== "number" || typeof right !== "number")
                            return unpredictable();
                        return expression.operator === "-" ? left - right : left * right;
                    default: {
                        const same = (typeof left === "number" && typeof right === "number") || (typeof left === "string" && typeof right === "string");
                        if (!same)
                            return unpredictable();
                        const [a, b] = [left, right];
                        return expression.operator === "<" ? a < b : expression.operator === "<=" ? a <= b : expression.operator === ">" ? a > b : a >= b;
                    }
                }
            }
            case "logical": {
                const left = value(expression.left);
                if (expression.operator === "&&")
                    return left ? value(expression.right) : left;
                if (expression.operator === "||")
                    return left ? left : value(expression.right);
                return left ?? value(expression.right);
            }
            case "conditional": return value(expression.test) ? value(expression.consequent) : value(expression.alternate);
            // A helper argument or constant: evaluated once, here, even when the body never uses it.
            case "let":
                variables.set(expression.name, value(expression.value));
                return value(expression.body);
            case "template": return expression.parts.map((part) => {
                if (typeof part === "string")
                    return part;
                const text = value(part);
                known(text);
                return isScalar(text) ? String(text) : unpredictable();
            }).join("");
            case "method": {
                const target = value(expression.target);
                const methodArgs = expression.args.map(value);
                if (!methodArgs.every(isScalar))
                    return unpredictable();
                // `[a, b].includes(x)` compares with `===`, so a new id may be an item or `x`. Other uses read its text.
                const equality = expression.name === "includes" && Array.isArray(target);
                known(target);
                for (const arg of methodArgs)
                    known(arg, equality);
                if (equality)
                    for (const item of target)
                        known(item, true);
                // A position argument would change the answer, and this client ignores it.
                const arity = METHOD_ARITY[expression.name];
                if (!arity || methodArgs.length < arity[0] || methodArgs.length > arity[1])
                    return unpredictable();
                if (STRING_METHODS.has(expression.name)) {
                    if (typeof target !== "string")
                        return unpredictable();
                    if (expression.name === "trim")
                        return target.trim();
                    if (expression.name === "toLowerCase")
                        return target.toLowerCase();
                    if (expression.name === "toUpperCase")
                        return target.toUpperCase();
                    if (typeof methodArgs[0] !== "string")
                        return unpredictable();
                    return expression.name === "startsWith" ? target.startsWith(methodArgs[0]) : target.endsWith(methodArgs[0]);
                }
                if (expression.name === "slice" && (typeof target === "string" || Array.isArray(target))) {
                    if (!methodArgs.every((arg) => arg === undefined || typeof arg === "number"))
                        return unpredictable();
                    return target.slice(methodArgs[0], methodArgs[1]);
                }
                if (expression.name === "includes" && (typeof target === "string" || Array.isArray(target))) {
                    if (typeof target === "string" && typeof methodArgs[0] !== "string")
                        return unpredictable();
                    if (Array.isArray(target) && !target.every(isScalar))
                        return unpredictable();
                    return target.includes(methodArgs[0] as string);
                }
                return unpredictable();
            }
            default:
                // An expression this client does not know, from a newer server.
                return unpredictable();
        }
    };
    const run = (list: WriteStep[]): void => {
        for (const step of list) {
            tick();
            switch (step?.kind) {
                case "get": {
                    if (++directGets > limits.maxDirectGets)
                        unpredictable();
                    const row = read(step.table, value(step.id)) ?? unpredictable();
                    charge(row);
                    if (++rowsReturned > limits.maxRowsReturned)
                        unpredictable();
                    variables.set(step.name, row);
                    break;
                }
                case "bind":
                    variables.set(step.name, value(step.value));
                    break;
                case "if":
                    run(value(step.test) ? step.consequent : step.alternate);
                    break;
                case "throw":
                    // The server rolls back every write, so there is nothing to show.
                    throw new Unpredictable();
                case "return":
                    // Evaluated for its throws. The value itself is not used.
                    if (step.value)
                        value(step.value);
                    throw new EarlyReturn();
                case "insert": {
                    const raw = scalarRecord(value(step.value));
                    // A new id is a reference the server fills in. A copied timestamp would be stored wrong.
                    for (const field of Object.values(raw))
                        known(field, true);
                    const stored = validatedFields(step.fields, raw, true, limits.maxValueBytes);
                    const id = insertId(inserts++, step);
                    if (id === undefined)
                        unpredictable();
                    made.add(id);
                    const row = { ...stored, id, createdAt: stamp, updatedAt: stamp };
                    checkIndexes(step.indexes, row);
                    written.set(`${step.table}\0${id}`, row);
                    record({ kind: "insert", table: step.table, row });
                    if (step.name)
                        variables.set(step.name, row);
                    break;
                }
                case "update": {
                    const id = value(step.id);
                    if (typeof id !== "string")
                        unpredictable();
                    const rawPatch = scalarRecord(value(step.patch));
                    for (const field of Object.values(rawPatch))
                        known(field, true);
                    const patch = validatedFields(step.fields, rawPatch, false, limits.maxValueBytes);
                    const base = read(step.table, id);
                    // The server may not patch it at all, and a view could show the patch on an old copy.
                    if (base === null)
                        unpredictable();
                    if (base) {
                        charge(base);
                        const next = withPatch(base, patch, stamp);
                        checkIndexes(step.indexes, next);
                        written.set(`${step.table}\0${id}`, next);
                    }
                    record({ kind: "update", table: step.table, id, patch, updatedAt: stamp });
                    break;
                }
                case "delete": {
                    const id = value(step.id);
                    if (typeof id !== "string")
                        unpredictable();
                    written.set(`${step.table}\0${id}`, null);
                    record({ kind: "delete", table: step.table, id });
                    break;
                }
                case "for": {
                    const items = value(step.array);
                    if (!Array.isArray(items))
                        unpredictable();
                    // By index, as `for...of` does: a hole is `undefined`, not skipped.
                    for (let index = 0; index < items.length; index += 1) {
                        // Each iteration counts, so even an empty body cannot loop without end.
                        tick();
                        if (step.index)
                            variables.set(step.index, index);
                        if (step.item)
                            variables.set(step.item, items[index]);
                        run(step.body);
                    }
                    break;
                }
                default:
                    // A step this client does not know, from a newer server.
                    unpredictable();
            }
        }
    };
    try {
        run(program.steps);
    }
    catch (error) {
        if (error instanceof Unpredictable)
            return null;
        if (!(error instanceof EarlyReturn))
            throw error;
    }
    return writes;
}

/** Pending predictions one page may hold. Later calls wait for the server without one. */
const MAX_PENDING = 64;
/** Confirmed temporary ids a page keeps. The oldest go first. */
const MAX_CONFIRMED = 1024;
const rowKey = (table: string, id: string) => `${table}\0${id}`;
/**
 * The insert whose row the mutation returns on every path that commits: the
 * program ends with `return row` or `return row.id`, `row` is an insert at the
 * top level (so it runs once, on every path), and no other step returns. Any
 * other shape could return a different row after a branch changes on the
 * server, so its new rows keep unconfirmed temporary ids.
 */
function returnedInsert(program: WriteProgram): { step: WriteStep; idOnly: boolean } | null {
    const last = program.steps.at(-1);
    if (last?.kind !== "return" || !last.value)
        return null;
    const { value } = last;
    const idOnly = value.kind === "member" && value.property.kind === "literal" && value.property.value === "id";
    const target = idOnly ? value.object : value;
    if (target.kind !== "variable")
        return null;
    const step = program.steps.find((candidate) => candidate.kind === "insert" && candidate.name === target.name);
    const returns = (steps: WriteStep[]): number => steps.reduce((count, candidate) => count + (candidate.kind === "return" ? 1 : candidate.kind === "if" ? returns(candidate.consequent) + returns(candidate.alternate) : candidate.kind === "for" ? returns(candidate.body) : 0), 0);
    return step && returns(program.steps) === 1 ? { step, idOnly } : null;
}
/** `serverValue` returns this while a view's value waits for a predicted call's ack. */
export const HELD: unique symbol = Symbol("nook.optimistic.held");
/** What the transport does with one mutation call while the server offers predictions. */
export type Prediction = {
    /**
     * True for a predicted call: it must be alone in flight among mutations, so
     * its ack settles everything before it. False for a call the client cannot
     * predict: it only hides later predictions until it ends.
     */
    exclusive: boolean;
    /** Called when the call is sent, with the arguments it sends (see `resolve`). */
    prepare(args?: readonly unknown[]): void;
    /**
     * Called before `prepare` when the call goes out without `ackAfterRefresh`
     * (the frame has no room for it). Its ack then says nothing about what the
     * queries show, so it no longer shows a prediction: it hides every later
     * call until it ends, and its ack fetches the views again.
     */
    untracked(): void;
    /**
     * Called once when the call ends. `reply` is the server's ack: its result,
     * and `stale` when its refresh did not finish. No reply: an error, or never sent.
     */
    done(reply?: {
        result: unknown;
        stale: boolean;
    }): void;
};
/** Thrown by `resolve` for a new row whose server id is not confirmed. */
export class UnconfirmedRow extends Error {
}
function sameJson(left: unknown, right: unknown): boolean {
    return left === right || JSON.stringify(left) === JSON.stringify(right);
}
type LayerHost = {
    /**
     * Shows a value to the subscription's listeners without changing its server
     * base. `invalidation` passes on a held server value's flag.
     */
    emit(subscriptionId: string, value: unknown, invalidation?: boolean): void;
    /** The value the subscription's listeners see now. */
    current(subscriptionId: string): unknown;
    /** Asks the server. A request that waits to be sent checks `wanted` first, and is not sent once it is false. */
    describe(request: {
        kind: "view";
        name: string;
        args: unknown[];
    } | {
        kind: "mutation";
        name: string;
    }, wanted: () => boolean): Promise<unknown>;
    /** Drops the subscription's value and asks the server for a fresh one. */
    resync(subscriptionId: string): void;
};
type PendingCall = {
    program: WriteProgram | null;
    args: readonly unknown[];
    auth: Record<string, unknown>;
    stamp: string;
    ids: Map<WriteStep, string[]>;
    writes: PredictedWrite[] | null;
    untracked?: boolean;
};
type WatchedSubscription = Parameters<OptimisticLayer["watch"]>[0];
type HeldValue = {
    value: unknown;
    invalidation: boolean;
};
/** Holds server bases, views, write programs, and pending predictions for one page. */
export class OptimisticLayer {
    #host: LayerHost;
    /** Whether the current server supports predictions. Unknown until its first `auth.result`. */
    #supported = false;
    #views = new Map<string, OptimisticView | null>();
    // The describe request in flight for each subscription. Only the latest
    // request for a subscription may set or clear its view, so an answer from
    // before an unwatch, remount, or reset is ignored.
    #describing = new Map<string, object>();
    #subscriptions = new Map<string, WatchedSubscription>();
    #bases = new Map<string, unknown>();
    /** Server values that arrived while a predicted call was in flight. Null when none is. */
    #held: Map<string, HeldValue> | null = null;
    /** The call in flight whose ack applies `#held`. */
    #holder: PendingCall | null = null;
    #programs = new Map<string, WriteProgram | null>();
    #requested = new Set<string>();
    #pending: PendingCall[] = [];
    /** Changes with each connection, so a describe answer from an earlier server is ignored. */
    #connection: object = {};
    /**
     * Temporary ids of predicted rows start with this. It is random per page, so
     * no real id has it. With the counter, an id is 36 characters, as a server
     * UUID is, so index key sizes match.
     */
    #newPrefix = `new-${Math.random().toString(36).slice(2, 15).padEnd(13, "0")}-`;
    #newCount = 0;
    /** Temporary id to the server's id, from mutation results. */
    #confirmed = new Map<string, string>();
    /** Rows as the pending calls of the latest rebuild leave them. `null` is a deleted row. */
    #overlay = new Map<string, Row | null>();
    constructor(host: LayerHost) {
        this.#host = host;
    }
    /** Whether the current connection's server offered predictions. */
    get supported(): boolean {
        return this.#supported;
    }
    /**
     * Records whether the server of a new connection supports predictions. Then
     * it describes every watched query and requested mutation.
     */
    connect(supported: boolean): void {
        this.#supported = supported;
        this.#connection = {};
        // A new connection can reach a new version of the app, so programs are described again.
        this.#programs.clear();
        if (!this.#supported)
            return;
        for (const subscription of this.#subscriptions.values())
            this.#describeView(subscription);
        for (const name of this.#requested)
            this.#describeMutation(name);
    }
    /** Records a watched subscription and asks the server once whether it is a view. */
    watch(subscription: {
        args: unknown[];
        name: string;
        subscriptionId: string;
    }): void {
        this.#subscriptions.set(subscription.subscriptionId, subscription);
        if (this.#supported)
            this.#describeView(subscription);
    }
    #describeView({ args, name, subscriptionId }: WatchedSubscription) {
        if (this.#views.has(subscriptionId))
            return;
        this.#views.set(subscriptionId, null);
        const request = {};
        this.#describing.set(subscriptionId, request);
        // `null` means "not a view" and stays. A failed request asks again at the next server value.
        const settle = (view: OptimisticView | null | undefined) => {
            if (this.#describing.get(subscriptionId) !== request)
                return;
            this.#describing.delete(subscriptionId);
            if (view) {
                this.#views.set(subscriptionId, view);
                this.#rebuild();
            }
            else if (view === undefined) {
                this.#views.delete(subscriptionId);
            }
        };
        void this.#host.describe({ kind: "view", name, args }, () => this.#describing.get(subscriptionId) === request).then((result) => settle(isRecord(result) ? result as OptimisticView : null), () => settle(undefined));
    }
    unwatch(subscriptionId: string): void {
        this.#views.delete(subscriptionId);
        this.#bases.delete(subscriptionId);
        this.#held?.delete(subscriptionId);
        this.#describing.delete(subscriptionId);
        this.#subscriptions.delete(subscriptionId);
    }
    /** Forgets one server base when the transport requests a fresh snapshot. */
    forgetBase(subscriptionId: string): void {
        this.#bases.delete(subscriptionId);
        this.#held?.delete(subscriptionId);
    }
    /**
     * Forgets views, bases, and predictions after an identity or connection
     * change. A view holds clauses evaluated with the caller's auth, and the
     * subscription ID does not include auth, so the replay must describe again.
     * Write programs stay: they read auth on the client at each call.
     */
    reset(): void {
        this.#views.clear();
        this.#bases.clear();
        this.#describing.clear();
        this.#held = null;
        this.#holder = null;
        this.#pending.length = 0;
    }
    /**
     * Turns the layer off for the page. Returns each subscription's newest
     * server value, held or not, so the transport shows it without predictions.
     * Calls still in flight end with nothing left to show.
     */
    stop(): Map<string, {
        value: unknown;
        invalidation: boolean;
    }> {
        const latest = new Map([...this.#bases].map(([subscriptionId, value]): [string, HeldValue] => [subscriptionId, { value, invalidation: false }]));
        for (const [subscriptionId, held] of this.#held ?? [])
            latest.set(subscriptionId, held);
        this.reset();
        this.#subscriptions.clear();
        this.#requested.clear();
        this.#programs.clear();
        return latest;
    }
    /** Fetches a mutation's write program before its first call. */
    prefetch(name: string): void {
        if (this.#requested.has(name))
            return;
        this.#requested.add(name);
        if (this.#supported)
            this.#describeMutation(name);
    }
    #describeMutation(name: string) {
        // An answer from an earlier connection's server is ignored.
        const connection = this.#connection;
        void this.#host.describe({ kind: "mutation", name }, () => connection === this.#connection && this.#requested.has(name)).then((result) => {
            if (connection === this.#connection)
                this.#programs.set(name, isRecord(result) && Array.isArray(result.steps) ? result as WriteProgram : null);
        }, 
        // A lost connection or a busy server. The next connection or call asks again.
        () => {
            if (connection === this.#connection)
                this.#requested.delete(name);
        });
    }
    /** True when the server answered that this subscription is not a view. */
    #confirmedNonView(subscriptionId: string): boolean {
        return this.#views.get(subscriptionId) === null && !this.#describing.has(subscriptionId);
    }
    /** Records a server value and returns what the listeners should see, or `HELD`. */
    serverValue(subscriptionId: string, value: unknown, invalidation: boolean = false): unknown {
        // While a predicted call is in flight, its own result may already be in
        // this value. Showing it and the prediction would apply the call twice,
        // so a view's value waits for the ack, which applies both steps at once.
        // Any value that may become a view waits too: a first value, a resync, or
        // a subscription whose description is pending, failed, or not asked yet.
        // Only confirmed non-views pass through: they never show predictions.
        if (this.#held && !this.#confirmedNonView(subscriptionId)) {
            // A reset that listeners must see (a new page set) stays with later values.
            const earlier = this.#held.get(subscriptionId)?.invalidation === true;
            this.#held.set(subscriptionId, { value, invalidation: earlier || invalidation });
            return HELD;
        }
        this.#bases.set(subscriptionId, value);
        const subscription = this.#subscriptions.get(subscriptionId);
        if (subscription && this.#supported)
            this.#describeView(subscription);
        this.#rebuild(subscriptionId);
        return this.#display(subscriptionId);
    }
    /**
     * Predicts one mutation call and shows it at once. Returns the transport's
     * hooks for the call, or `null` when the server offers no predictions. A
     * call with no prediction gets hooks too: until it ends, later predictions
     * do not show, since its writes come first on the server.
     */
    predict(name: string, args: readonly unknown[], auth: Record<string, unknown>): Prediction | null {
        this.prefetch(name);
        if (!this.#supported)
            return null;
        const pending: PendingCall = { program: this.#programs.get(name) ?? null, args, auth, stamp: this.#stamp(), ids: new Map(), writes: null };
        // A dry run: a call that writes nothing the client can show is not predicted.
        const dryRun = pending.program && this.#pending.length < MAX_PENDING
            ? this.#run(pending, this.#rebuild())
            : null;
        if (!dryRun || dryRun.length === 0)
            pending.program = null;
        this.#pending.push(pending);
        if (!pending.program)
            return this.#barrier(pending);
        this.#rebuild();
        let finished = false;
        return {
            exclusive: true,
            prepare: (sent) => {
                // The arguments as sent, with confirmed ids in place of temporary ones.
                if (sent)
                    pending.args = sent;
                if (!pending.untracked && this.#pending.includes(pending)) {
                    this.#held = new Map();
                    this.#holder = pending;
                }
                this.#rebuild();
            },
            untracked: () => {
                pending.untracked = true;
                this.#rebuild();
            },
            done: (reply) => {
                if (finished)
                    return;
                finished = true;
                // Only the call in flight ends the hold. A queued call can fail first.
                const released: { subscriptionId: string; invalidation: boolean }[] = [];
                if (this.#holder === pending) {
                    const held = this.#held ?? new Map();
                    this.#held = null;
                    this.#holder = null;
                    if (reply?.stale) {
                        // The refresh did not finish, so no held value is known to have this write.
                        this.#resync(held.keys());
                    }
                    else {
                        for (const [subscriptionId, { value, invalidation }] of held) {
                            const subscription = this.#subscriptions.get(subscriptionId);
                            if (!subscription)
                                continue;
                            this.#bases.set(subscriptionId, value);
                            released.push({ subscriptionId, invalidation });
                            // As in `serverValue`: a failed describe asks again at the next value.
                            if (this.#supported)
                                this.#describeView(subscription);
                        }
                    }
                }
                else if (reply?.stale) {
                    // An untracked call: its writes may be in no server value yet.
                    this.#resync([]);
                }
                // A new row's id is confirmed only where the server returns it.
                if (reply) {
                    this.#confirm(pending, reply.result);
                    // Later calls that name the new row predict over the server's row now.
                    for (const later of this.#pending)
                        later.args = this.resolve(later.args, false);
                }
                const index = this.#pending.indexOf(pending);
                if (index >= 0)
                    this.#pending.splice(index, 1);
                this.#rebuild();
                // Views show through the rebuild. Other released values show as they
                // are, with their reset flag: a paginated query is never a view.
                for (const { subscriptionId, invalidation } of released) {
                    if (!this.#views.get(subscriptionId))
                        this.#host.emit(subscriptionId, this.#bases.get(subscriptionId), invalidation);
                }
            }
        };
    }
    /** The hooks of a call with no prediction. When it ends, later predictions show over the newest server values. */
    #barrier(pending: PendingCall): Prediction {
        let finished = false;
        return {
            exclusive: false,
            prepare: () => { },
            untracked: () => { },
            done: (reply) => {
                if (finished)
                    return;
                finished = true;
                // Its writes may be in no server value yet.
                if (reply?.stale)
                    this.#resync([]);
                const index = this.#pending.indexOf(pending);
                if (index >= 0)
                    this.#pending.splice(index, 1);
                this.#rebuild();
            }
        };
    }
    /**
     * Fetches the given subscriptions again, and every one that is or may become
     * a view, so none shows old rows as confirmed or predicts over them.
     */
    #resync(subscriptionIds: Iterable<string>) {
        const unsure = [...this.#subscriptions.keys()].filter((subscriptionId) => !this.#confirmedNonView(subscriptionId));
        for (const subscriptionId of new Set([...subscriptionIds, ...unsure]))
            this.#host.resync(subscriptionId);
    }
    /** Runs one pending call's program over `readRow`. */
    #run(pending: PendingCall, readRow: ReadRow): PredictedWrite[] | null {
        // Temporary ids of this page, and the timestamps of this call and the pending ones.
        const generated: Generated = (value) => typeof value !== "string" ? undefined
            : value.startsWith(this.#newPrefix) ? "id"
                : value === pending.stamp || this.#pending.some((other) => other.stamp === value) ? "time"
                    : undefined;
        if (!pending.program || pending.untracked)
            return null;
        return runWriteProgram(pending.program, pending.args, pending.auth, readRow, pending.stamp, this.#idSource(pending), generated);
    }
    /**
     * Temporary ids for one run of a call's program. Each insert step keeps its
     * own ids at every rebuild, so when a row read changes which inserts run, an
     * id never moves to a different insert.
     */
    #idSource(pending: PendingCall) {
        const runs = new Map<WriteStep, number>();
        return (_index: number, step: WriteStep) => {
            const occurrence = runs.get(step) ?? 0;
            runs.set(step, occurrence + 1);
            const ids = pending.ids.get(step) ?? [];
            pending.ids.set(step, ids);
            ids[occurrence] ??= `${this.#newPrefix}${String(++this.#newCount).padStart(18, "0")}`;
            return ids[occurrence];
        };
    }
    /**
     * Learns the server id of the call's returned new row. Only a program whose
     * shape fixes the result qualifies (see `returnedInsert`), so the result is
     * always that insert's row or id, never a row from another branch.
     */
    #confirm(pending: PendingCall, result: unknown) {
        const returned = pending.program && returnedInsert(pending.program);
        const temporary = returned && pending.ids.get(returned.step)?.[0];
        if (!temporary)
            return;
        const real = returned!.idOnly ? result : isRecord(result) ? result.id : undefined;
        if (typeof real !== "string" || real.startsWith(this.#newPrefix))
            return;
        this.#confirmed.set(temporary, real);
        if (this.#confirmed.size > MAX_CONFIRMED)
            this.#confirmed.delete(this.#confirmed.keys().next().value!);
    }
    /**
     * Replaces temporary ids in a call's arguments with confirmed server ids.
     * With `strict`, throws `UnconfirmedRow` when the server never confirmed
     * one, so the call is not sent with an id the server does not know.
     * Otherwise it leaves that id. Returns the same value when nothing changes.
     */
    resolve<T>(value: T, strict: boolean = true): T {
        // A page that made no temporary id has none to replace.
        if (this.#newCount === 0)
            return value;
        const visit = (node: unknown): unknown => {
            if (typeof node === "string") {
                if (!node.startsWith(this.#newPrefix))
                    return node;
                const id = this.#confirmed.get(node);
                if (id !== undefined)
                    return id;
                if (strict)
                    throw new UnconfirmedRow();
                return node;
            }
            if (node === null || typeof node !== "object")
                return node;
            let changed = false;
            const entries = Object.entries(node).map(([key, item]): [string, unknown] => {
                const next = visit(item);
                changed ||= next !== item;
                return [key, next];
            });
            if (!changed)
                return node;
            return Array.isArray(node) ? entries.map(([, item]) => item) : Object.fromEntries(entries);
        };
        return visit(value) as T;
    }
    /** What one subscription shows: its server base, then the pending writes. */
    #display(subscriptionId: string): unknown {
        const base = this.#bases.get(subscriptionId);
        const view = this.#views.get(subscriptionId);
        if (!view)
            return base;
        const writes = this.#pending.flatMap((pending) => pending.writes ?? []);
        return applyPredictedWrites(view, base, writes, (table, id) => this.#row(table, id));
    }
    /**
     * A row as the pending calls leave it, else as the server bases show it.
     * Two queries can show different versions of a row while one refreshes,
     * or one can show it deleted. Then neither is known to be current, so the
     * row is unknown.
     */
    #row(table: string, id: string): Row | null | undefined {
        const key = rowKey(table, id);
        if (this.#overlay.has(key))
            return this.#overlay.get(key) ?? undefined;
        let found: Row | undefined;
        for (const [subscriptionId, view] of this.#views) {
            if (view?.table !== table || !this.#bases.has(subscriptionId))
                continue;
            const base = this.#bases.get(subscriptionId);
            // A `get` of this id that shows no row says it was deleted, which no other copy can outvote.
            if (view.kind === "get" && view.id === id && !isRow(base))
                return null;
            const row = (Array.isArray(base) ? base : [base]).find((candidate) => isRow(candidate) && candidate.id === id);
            if (!isRow(row))
                continue;
            if (found && !sameJson(found, row))
                return null;
            found = row;
        }
        return found;
    }
    /**
     * Runs every pending program again, in call order, over the server bases,
     * and emits each view that changed. A call that cannot be predicted now
     * hides itself and every later call, because they may depend on it.
     * `skip` is the subscription whose new value the caller returns itself.
     */
    #rebuild(skip?: string): ReadRow {
        this.#overlay = new Map();
        const readRow: ReadRow = (table, id) => this.#row(table, id);
        let blocked = false;
        for (const pending of this.#pending) {
            pending.writes = blocked ? null : this.#run(pending, readRow);
            if (!pending.writes) {
                blocked = true;
                continue;
            }
            for (const write of pending.writes) {
                const key = rowKey(write.table, write.kind === "insert" ? write.row.id : write.id);
                if (write.kind === "insert")
                    this.#overlay.set(key, write.row);
                else if (write.kind === "delete")
                    this.#overlay.set(key, null);
                else {
                    const base = this.#row(write.table, write.id);
                    if (base)
                        this.#overlay.set(key, withPatch(base, write.patch, write.updatedAt));
                }
            }
        }
        for (const subscriptionId of this.#bases.keys()) {
            if (subscriptionId === skip || !this.#views.get(subscriptionId))
                continue;
            const next = this.#display(subscriptionId);
            if (!sameJson(next, this.#host.current(subscriptionId)))
                this.#host.emit(subscriptionId, next);
        }
        return readRow;
    }
    /**
     * Now, or 1 ms after the latest timestamp any server base shows, whichever is
     * later. The server stamps a write with its own clock, so a predicted row
     * sorts as the newest, as the server's row will.
     */
    #stamp() {
        let latest = Date.now();
        for (const base of this.#bases.values()) {
            for (const row of Array.isArray(base) ? base : [base]) {
                if (!isRow(row))
                    continue;
                for (const time of [row.createdAt, row.updatedAt]) {
                    const parsed = typeof time === "string" ? Date.parse(time) : Number.NaN;
                    if (parsed >= latest)
                        latest = parsed + 1;
                }
            }
        }
        return new Date(latest).toISOString();
    }
}
