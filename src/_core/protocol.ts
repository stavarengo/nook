// Protocol messages as discriminated unions: the client <-> server WebSocket
// frames (tagged on `op`) and the source-runtime parent <-> worker IPC frames
// (tagged on `type`).
import { isPlainObject, type JsonRecord } from "./json.js";
import type { QueryPatchOperation, QueryVersion } from "./query-patches.js";
export const ACTION_ARGS_MAX_BYTES: number = 16 * 1024;
export const ACTION_RESULT_MAX_BYTES: number = 48 * 1024;
export const ACTION_TIMEOUT_MS = 5_000;
/** Signed-in clients send auth.connect as the first frame, then wait for auth.result. */
export const WEBSOCKET_AUTH_PROTOCOL = "nook.auth.v1";
export const WEBSOCKET_AUTH_TIMEOUT_MS = 5_000;
export const WEBSOCKET_AUTH_MAX_BYTES: number = 16 * 1024;
export const MAX_PENDING_WEBSOCKET_AUTH = 256;
/**
 * The most writes (`mutation.run` and `action.run`) that one connection can
 * have in flight. The server rejects one more. The SDK client never sends one
 * more: it holds later writes in call order until a slot frees.
 */
export const MAX_IN_FLIGHT_WRITES_PER_CONNECTION = 4;
/** The most queries one connection keeps open by default. Every write runs each open query again, so the cap bounds that work. */
export const MAX_SUBSCRIPTIONS_PER_CONNECTION = 128;
/** A correlation id echoed back on the matching result, when the client sends one. */
export type RequestId = string | number | undefined;
export type AuthGetMessage = {
    op: "auth.get";
    id?: RequestId;
};
/**
 * Replaces the identity token of an open signed-in connection with a newer one
 * for the same user, so the socket outlives the old token's expiry. The server
 * answers with `auth.result`. Send it only when the first `auth.result` of the
 * connection carried `authRefresh`.
 */
export type AuthRefreshMessage = {
    op: "auth.refresh";
    id?: RequestId;
    token: string;
};
/** A server that accepts `auth.refresh` puts this in the first `auth.result` of a connection. */
export const AUTH_REFRESH_VERSION = 1;
export type QuerySubscribeMessage = {
    op: "query.subscribe";
    id?: RequestId;
    name: string;
    args?: unknown[];
    patches?: true;
};
export type QueryUnsubscribeMessage = {
    op: "query.unsubscribe";
    id?: RequestId;
    subscriptionId: string;
};
export type MutationRunMessage = {
    op: "mutation.run";
    id?: RequestId;
    name: string;
    args?: unknown[];
    /**
     * Send `mutation.result` only after the refresh this commit starts has sent
     * this connection's query updates. `await` then means "my queries show it".
     */
    ackAfterRefresh?: true;
};
export type ActionRunMessage = {
    op: "action.run";
    id?: RequestId;
    name: string;
    args?: unknown[];
};
/**
 * Upper bounds of the timing histogram buckets, in ms. One more bucket holds
 * larger values. The server and the SDK use the same bounds, so the server can
 * add client bucket counts directly.
 */
export const TIMING_BUCKET_BOUNDS_MS = [
    0.1, 0.25, 0.5, 1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000
] as const;
/** Browser timings the SDK measures. */
export const CLIENT_TIMING_KINDS = [
    "page_load.first_result",
    "query.first_result",
    "mutation.ack",
    "reconnect.resync"
] as const;
export type ClientTimingKind = (typeof CLIENT_TIMING_KINDS)[number];
/** A server that accepts `client.timings` puts this in the first `auth.result` of a connection. */
export const CLIENT_TIMINGS_VERSION = 1;
/** The most samples of one kind in one `client.timings` message. */
export const CLIENT_TIMINGS_MAX_COUNT = 1000;
/** The SDK waits at least this long between two `client.timings` messages. */
export const CLIENT_TIMINGS_MIN_GAP_MS = 10_000;
/**
 * Aggregate browser timings. For each kind, one count per bucket of
 * `TIMING_BUCKET_BOUNDS_MS`, then one count for larger values. The server
 * sends no reply.
 */
export type ClientTimingsMessage = {
    op: "client.timings";
    /** There is no reply to match, so there is never a request id. */
    id?: never;
    timings: Partial<Record<ClientTimingKind, number[]>>;
};
/**
 * Version of the optimistic-update contract. A server sets it on the first
 * `auth.result` of a connection when it answers `optimistic.describe` and
 * honors `ackAfterRefresh`.
 */
export const OPTIMISTIC_VERSION = 1;
/** The largest WebSocket message the app runtime accepts from a client. */
export const MAX_CLIENT_MESSAGE_BYTES: number = 64 * 1024;
/** The `ctx.auth` fields a write program may read. Any other field gives no program. */
export const OPTIMISTIC_AUTH_FIELDS: readonly string[] = [
    "userId", "isSignedIn", "isGuest", "isAuthenticated", "provider", "displayName", "email", "emailVerified", "picture", "subject"
];
function requestId(value: unknown): { id?: RequestId; valid: boolean } {
    if (value === undefined || typeof value === "string" || (typeof value === "number" && Number.isFinite(value))) {
        return { id: value, valid: true };
    }
    return { valid: false };
}
function trueFlag(value: unknown): { on: boolean; valid: boolean } {
    if (value === undefined || value === false) {
        return { on: false, valid: true };
    }
    return value === true ? { on: true, valid: true } : { on: false, valid: false };
}
/**
 * Asks the server how the client can predict one query result (`view`) or one
 * mutation's writes (`mutation`). The answer is `optimistic.result`. A `null`
 * result means "no prediction", and the client waits for the server.
 */
export type OptimisticDescribeMessage = {
    op: "optimistic.describe";
    id?: RequestId;
    kind: "view";
    name: string;
    args?: unknown[];
} | {
    op: "optimistic.describe";
    id?: RequestId;
    kind: "mutation";
    name: string;
};
/** Every message a client may send over the app WebSocket. */
export type ClientMessage = AuthGetMessage | AuthRefreshMessage | QuerySubscribeMessage | QueryUnsubscribeMessage | MutationRunMessage | ActionRunMessage | ClientTimingsMessage | OptimisticDescribeMessage;
/** A validated client message the server dispatches. Timings stay out: their
 * payload is validated by the timings recorder, which never replies. */
export type DispatchClientMessage = Exclude<ClientMessage, ClientTimingsMessage>;
/** The result of checking one raw client frame at the server boundary. */
export type ParsedClientFrame = {
    kind: "timings";
    frame: unknown;
} | {
    kind: "message";
    message: DispatchClientMessage;
} | {
    kind: "invalid";
    id?: RequestId;
};
/**
 * Check one parsed JSON frame against the client-message union. Extra fields
 * from newer clients are dropped. A `false` flag reads as absent. Required
 * fields and `args` must have the right type or the frame is invalid. An
 * invalid frame keeps its request id when the id itself is valid, so the
 * server can fail that one request and keep the connection open.
 */
export function parseClientFrame(value: unknown): ParsedClientFrame {
    if (!isPlainObject(value)) {
        return { kind: "invalid" };
    }
    // Timings route first and stay unvalidated here: the recorder validates
    // deeply, rate-limits, and never replies, even to malformed frames.
    if (value.op === "client.timings") {
        return { frame: value, kind: "timings" };
    }
    const { id, valid: idValid } = requestId(value.id);
    if (!idValid) {
        return { kind: "invalid" };
    }
    const invalid: ParsedClientFrame = id === undefined ? { kind: "invalid" } : { id, kind: "invalid" };
    const argsValid = value.args === undefined || Array.isArray(value.args);
    const args = Array.isArray(value.args) ? { args: value.args } : {};
    const named = typeof value.name === "string" ? { name: value.name } : null;
    switch (value.op) {
        case "auth.get":
            return { kind: "message", message: { ...(id === undefined ? {} : { id }), op: "auth.get" } };
        case "auth.refresh":
            // Same token rules as the auth.connect frame.
            return typeof value.token === "string" && value.token && value.token.length <= WEBSOCKET_AUTH_MAX_BYTES &&
                !/\s|,/.test(value.token)
                ? { kind: "message", message: { ...(id === undefined ? {} : { id }), op: "auth.refresh", token: value.token } }
                : invalid;
        case "query.subscribe": {
            const patches = trueFlag(value.patches);
            if (!named || !argsValid || !patches.valid) {
                return invalid;
            }
            return {
                kind: "message",
                message: { ...(id === undefined ? {} : { id }), ...named, ...args, ...(patches.on ? { patches: true } : {}), op: "query.subscribe" }
            };
        }
        case "query.unsubscribe":
            return typeof value.subscriptionId === "string"
                ? { kind: "message", message: { ...(id === undefined ? {} : { id }), op: "query.unsubscribe", subscriptionId: value.subscriptionId } }
                : invalid;
        case "mutation.run": {
            const ack = trueFlag(value.ackAfterRefresh);
            if (!named || !argsValid || !ack.valid) {
                return invalid;
            }
            return {
                kind: "message",
                message: { ...(ack.on ? { ackAfterRefresh: true } : {}), ...(id === undefined ? {} : { id }), ...named, ...args, op: "mutation.run" }
            };
        }
        case "action.run":
            return named && argsValid
                ? { kind: "message", message: { ...(id === undefined ? {} : { id }), ...named, ...args, op: "action.run" } }
                : invalid;
        case "optimistic.describe":
            if (!named) {
                return invalid;
            }
            if (value.kind === "view") {
                return argsValid
                    ? { kind: "message", message: { ...(id === undefined ? {} : { id }), ...named, ...args, kind: "view", op: "optimistic.describe" } }
                    : invalid;
            }
            return value.kind === "mutation"
                ? { kind: "message", message: { ...(id === undefined ? {} : { id }), ...named, kind: "mutation", op: "optimistic.describe" } }
                : invalid;
        default:
            return invalid;
    }
}
export type AuthResultMessage = {
    op: "auth.result";
    id?: RequestId;
    ok: true;
    auth: JsonRecord;
    /** Set on the first frame of a connection when the server accepts `client.timings`. */
    clientTimings?: typeof CLIENT_TIMINGS_VERSION;
    /** Set on the first frame of a connection when the server supports optimistic updates. */
    optimistic?: typeof OPTIMISTIC_VERSION;
    /** Set on the first frame of a signed-in connection when the server accepts `auth.refresh`. */
    authRefresh?: typeof AUTH_REFRESH_VERSION;
};
export type QueryUnsubscribeResultMessage = {
    op: "query.unsubscribe.result";
    id?: RequestId;
    ok: true;
};
export type MutationResultMessage = {
    op: "mutation.result";
    id?: RequestId;
    ok: true;
    result: unknown;
    /**
     * With `ackAfterRefresh`: the refresh did not send every query result in
     * time, so the client must fetch its predicted queries again.
     */
    stale?: true;
};
export type ActionResultMessage = {
    op: "action.result";
    id?: RequestId;
    ok: true;
    result: unknown;
};
/**
 * `query.result` has two shapes: the first delivery carries `ok`/`id`, later
 * deliveries carry `invalidation: true`.
 */
export type InitialQueryResultMessage = {
    op: "query.result";
    subscriptionId: string;
    name: string;
    ok: true;
    id: unknown;
    data: unknown;
    version?: QueryVersion;
};
export type InvalidationQueryResultMessage = {
    op: "query.result";
    subscriptionId: string;
    name: string;
    invalidation: true;
    data: unknown;
    version?: QueryVersion;
};
export type QueryPatchMessage = {
    op: "query.patch";
    subscriptionId: string;
    name: string;
    invalidation: true;
    base: QueryVersion;
    version: QueryVersion;
    operations: QueryPatchOperation[];
};
export type QueryErrorMessage = {
    op: "query.error";
    subscriptionId: string;
    name: string;
    error: string;
    requestId?: number;
};
/** Generic failure frame. */
export type ErrorMessage = {
    op: "error";
    id?: RequestId;
    ok: false;
    error: string;
    code?: string;
};
/**
 * Server -> client live-reload signal. Sent by the dev server on a rebuild
 * (no payload) and by the server on a redeploy (carries the new
 * `clientBundleHash` so the client can no-op if it already has that bundle).
 * The SDK client transport reacts by reloading the page.
 */
export type RefreshMessage = {
    op: "refresh";
    clientBundleHash?: string;
};
/**
 * A query whose result is exactly the rows of one indexed read, in index
 * order, with no other change. The client can keep it current from row
 * writes. `range` results are a row array, a row or null (`first`), or a
 * shorter array (`limit`). `get` results are one row or null. `table` is an
 * opaque token, so table names stay private.
 */
export type OptimisticView = {
    kind: "get";
    table: string;
    id: string;
} | {
    kind: "range";
    table: string;
    /** The complete sort key: the index fields, then `createdAt` and `id`. */
    sortFields: string[];
    order: "asc" | "desc";
    clauses: {
        field: string;
        op: "eq" | "gt" | "gte" | "lt" | "lte";
        value: unknown;
    }[];
    first?: true;
    limit?: number;
};
/** A pure value in a write program. `variable` names a loop value or a row read. */
export type WriteExpression = {
    kind: "literal";
    value: string | number | boolean | null;
} | {
    kind: "argument";
    index: number;
} | {
    kind: "variable";
    name: string;
} | {
    kind: "auth";
    property: string;
} | {
    kind: "member";
    object: WriteExpression;
    property: WriteExpression;
    optional?: true;
} | {
    kind: "object";
    entries: {
        key: string;
        value: WriteExpression;
    }[];
} | {
    kind: "not";
    value: WriteExpression;
} | {
    kind: "binary";
    operator: "===" | "!==" | "<" | "<=" | ">" | ">=" | "+" | "-" | "*";
    left: WriteExpression;
    right: WriteExpression;
} | {
    kind: "logical";
    operator: "&&" | "||" | "??";
    left: WriteExpression;
    right: WriteExpression;
} | {
    kind: "let";
    name: string;
    value: WriteExpression;
    body: WriteExpression;
} | {
    kind: "conditional";
    test: WriteExpression;
    consequent: WriteExpression;
    alternate: WriteExpression;
} | {
    kind: "template";
    parts: (string | WriteExpression)[];
} | {
    kind: "method";
    name: "trim" | "toLowerCase" | "toUpperCase" | "slice" | "includes" | "startsWith" | "endsWith";
    target: WriteExpression;
    args: WriteExpression[];
};
/**
 * One field of a written table, so the client validates a write exactly as the
 * server does and never shows a write the server rejects for its schema.
 */
export type WriteField = {
    kind: "string" | "number" | "boolean" | "id" | "userId";
    optional?: true;
    defaultValue?: string | number | boolean;
};
/**
 * One step of a mutation's write program. `get` reads one row by ID into a
 * variable, and `insert` can bind the new row. `bind` evaluates a value into a variable, so a value that throws
 * on the server stops the prediction too. `throw` means the server rolls
 * back, so there is no prediction. `return` keeps the writes before it; its `value` is what the handler returns.
 * `table` is the same opaque token as in `OptimisticView`.
 */
export type WriteStep = {
    kind: "insert";
    table: string;
    value: WriteExpression;
    fields: Record<string, WriteField>;
    indexes: string[][];
    name?: string;
} | {
    kind: "update";
    table: string;
    id: WriteExpression;
    patch: WriteExpression;
    fields: Record<string, WriteField>;
    indexes: string[][];
} | {
    kind: "delete";
    table: string;
    id: WriteExpression;
} | {
    kind: "get";
    table: string;
    id: WriteExpression;
    name: string;
} | {
    kind: "bind";
    name: string;
    value: WriteExpression;
} | {
    kind: "if";
    test: WriteExpression;
    consequent: WriteStep[];
    alternate: WriteStep[];
} | {
    kind: "throw";
} | {
    kind: "return";
    value?: WriteExpression;
} | {
    kind: "for";
    array: WriteExpression;
    index?: string;
    item?: string;
    body: WriteStep[];
};
/** The app's per-call database budgets, as the server enforces them. A call past one gives no prediction. */
export type WriteLimits = {
    maxBytesRead: number;
    maxDirectGets: number;
    maxIndexKeyBytes: number;
    maxRowsRead: number;
    maxRowsReturned: number;
    maxValueBytes: number;
    maxWrites: number;
};
/**
 * A client that does not know `version`, or any node in it, makes no
 * prediction. `indexes` on a write step are the table's full index field
 * lists, so the client can check index key sizes.
 */
export type WriteProgram = {
    version: typeof OPTIMISTIC_VERSION;
    steps: WriteStep[];
    limits: WriteLimits;
};
export type OptimisticResultMessage = {
    op: "optimistic.result";
    id?: RequestId;
    ok: true;
    result: OptimisticView | WriteProgram | null;
};
/** Every message the server may send to a client over the WebSocket. */
export type ServerMessage = AuthResultMessage | QueryUnsubscribeResultMessage | MutationResultMessage | ActionResultMessage | InitialQueryResultMessage | InvalidationQueryResultMessage | QueryPatchMessage | QueryErrorMessage | ErrorMessage | RefreshMessage | OptimisticResultMessage;
export type SourceOp = "query" | "mutation" | "endpoint" | "action" | "guest-upgrade";
/** Parent -> worker: run a handler against a source artifact. */
export type SourceRunMessage = {
    type: "source-runtime.run";
    request: SourceRunRequest;
    codeCache?: SourceCodeCacheEntry;
};
/** Compiled code only, created before the worker evaluates app code. */
export type SourceCodeCacheEntry = {
    bundleHash: string;
    cachedData: Uint8Array;
};
export type SourceCompiledMessage = {
    type: "source-runtime.compiled";
    bundleHash: string;
    cachedData?: Uint8Array;
};
export type SourceRunRequest = {
    op: SourceOp;
    name: string;
    artifact: JsonRecord;
    auth: JsonRecord;
    args?: unknown[];
    env?: Record<string, string>;
    rows?: JsonRecord;
    allowFetch?: boolean;
    databaseApiVersion?: number;
    endpointRequest?: JsonRecord;
    readOnly?: boolean;
};
/** Worker -> parent: relayed outbound fetch request. */
export type SourceFetchMessage = {
    type: "source-runtime.fetch";
    id: number;
    request: JsonRecord;
};
/** Worker -> parent: relayed database operation. */
export type SourceDatabaseMessage = {
    type: "source-runtime.database";
    id: number;
    operation: JsonRecord;
};
/** Worker -> parent: an app `ctx.log` call. Fire and forget: there is no reply. */
export type SourceLogMessage = {
    type: "source-runtime.log";
    level: "error" | "info" | "warn";
    message: string;
    data: unknown;
};
/** Worker -> parent: final result of a run (ok or error). */
export type SourceResultOk = {
    type: "source-runtime.result";
    ok: true;
} & JsonRecord;
export type SourceResultError = {
    type: "source-runtime.result";
    ok: false;
    error: {
        message: string;
        name: string;
        stack?: string;
    };
};
export type SourceResultMessage = SourceResultOk | SourceResultError;
/** Parent -> worker: resolution of a relayed fetch. */
export type SourceFetchResultMessage = {
    type: "source-runtime.fetch.result";
    id: number;
    ok: true;
    response: JsonRecord;
} | {
    type: "source-runtime.fetch.result";
    id: number;
    ok: false;
    error: {
        message: string;
    };
};
/** Parent -> worker: resolution of a relayed database operation. */
export type SourceDatabaseResultMessage = {
    type: "source-runtime.database.result";
    id: number;
    ok: true;
    result: unknown;
} | {
    type: "source-runtime.database.result";
    id: number;
    ok: false;
    error: {
        message: string;
    };
};
/** Messages sent parent -> worker. */
export type SourceToWorkerMessage = SourceRunMessage | SourceFetchResultMessage | SourceDatabaseResultMessage;
/** Messages sent worker -> parent. */
export type SourceFromWorkerMessage = SourceCompiledMessage | SourceFetchMessage | SourceDatabaseMessage | SourceLogMessage | SourceResultMessage;
/** Every source-runtime IPC message, in either direction. */
export type SourceRuntimeMessage = SourceToWorkerMessage | SourceFromWorkerMessage;
