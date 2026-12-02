// WebSocket lifecycle and message protocol: connect/reconnect, send,
// request/response correlation, subscription dispatch, and the query value
// cache + listeners.
import { basePath, canAccessApp, currentGuestName, emitAuth, getAuth, getAuthResumeStarted, isAuthIdentity, isSignedOutAuth, setAuth, setAuthToken, storedAuthToken } from "./internal.js";
import { checkSessionAfterHandshakeFailure, ensureAuthInitialized, recheckAuthAfterDisconnect, refreshAccountTokenIfNeeded, stopAuthAfterConnectionFailure } from "./auth.js";
import { subscriptionIdFromWireArgs } from "../subscription.js";
import { clientTimings } from "./telemetry.js";
import { HELD, OptimisticLayer, UnconfirmedRow, type Prediction } from "./optimistic.js";
// Both ends of this WebSocket protocol share the _core unions: the host
// dispatches on `ClientMessage` and the SDK client below dispatches on
// `ServerMessage`.
import { AUTH_REFRESH_VERSION, MAX_CLIENT_MESSAGE_BYTES, WEBSOCKET_AUTH_PROTOCOL, MAX_IN_FLIGHT_WRITES_PER_CONNECTION, OPTIMISTIC_VERSION, applyQueryPatch, cloneJson, isQueryVersion, type ClientMessage, type QuerySubscribeMessage, type QueryVersion, type ServerMessage } from "../_core/index.js";
type Subscription = {
    args: unknown[];
    name: string;
    subscriptionId: string;
};
type PendingRequest = {
    resolve: (value: unknown, stale?: boolean) => void;
    reject: (error: unknown) => void;
    socket?: WebSocket;
};
type TokenSwap = {
    failures: number;
    id?: number;
    next?: string;
};
type DescribeRequest = Parameters<ConstructorParameters<typeof OptimisticLayer>[0]["describe"]>[0];
type WaitingDescribe = {
    start: () => void;
    fail: (error: Error) => void;
    wanted: () => boolean;
};
type QueuedWrite = {
    exclusive: boolean;
    start: () => void;
    fail: (error: Error) => void;
};
type WriteBody = {
    args?: unknown[];
    [key: string]: unknown;
};
let socket: WebSocket | null = null;
// Signed-in sockets stay unavailable to application frames until auth.result.
const waitingForAuth = new WeakMap<WebSocket, Promise<void>>();
let connectionRevision = 0;
let hasOpenedConnection = false;
// Consecutive handshake failures since the last open socket. The first one
// rechecks the session so a rejected upgrade (which browsers report as a plain
// close) surfaces as a sign-in problem. Later ones back off and retry.
let handshakeFailures = 0;
let nextRequestId = 1;
// Consecutive closes of a socket that had opened. Reconnects wait 500 ms, then
// double up to 10 s, so a server restart does not get a retry every half
// second from every tab. The count resets after a socket stays open for a
// while, not on open, so a server that accepts and then drops sockets still
// backs off.
let reconnectAttempts = 0;
// Which socket is waiting to count as stable. A close clears it, so the
// pending reset checks this instead of needing `window.clearTimeout`, which
// not every host shim provides.
let stabilizingSocket: WebSocket | null = null;
const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 10_000;
const STABLE_CONNECTION_MS = 30_000;
// Random jitter between half and the full delay so many tabs do not reconnect
// at the same moment.
export function reconnectDelayMs(attempt: number): number {
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** Math.min(attempt, 30));
    return Math.round(delay * (0.5 + Math.random() * 0.5));
}
let refreshRequested = false;
const queryErrors = new Map<string, Error>();
const queryValues = new Map<string, unknown>();
const queryRequestIds = new Map<string, number>();
// Keep each patch base private. Listeners share a separate copy of the result.
const queryPatchBases = new Map<string, { value: unknown; version: QueryVersion }>();
const retiredQueryStreams = new Map<string, Set<string>>();
const queryResyncing = new Set<string>();
const versionedQueries = new Set<string>();
const MAX_RETIRED_QUERY_STREAMS = 32;
const queryListeners = new Map<string, Set<QueryListener>>();
const pending = new Map<number, PendingRequest>();
const activeSubscriptions = new Map<string, Subscription>();
// Automatic optimistic updates. On when the server offers them and the page
// does not turn them off. Server values pass through the layer, which adds the
// predicted writes of mutations that the server has not confirmed yet.
let optimisticEnabled = true;
const optimistic = new OptimisticLayer({
    // A prediction never hides a query error. The next server value clears it.
    // A listener that throws here must not break the call that caused the update.
    emit: (subscriptionId, value, invalidation) => {
        if (!queryErrors.has(subscriptionId))
            guarded(() => deliverQuery(subscriptionId, value, { invalidation: invalidation === true }));
    },
    current: (subscriptionId) => queryValues.get(subscriptionId),
    describe: (message, wanted) => ask("optimistic.describe", message, () => optimisticEnabled && wanted()),
    resync: (subscriptionId) => guarded(() => requestQuerySnapshot(subscriptionId))
});
// Sockets whose first `auth.result` told the layer what the server supports.
const optimisticSockets = new WeakSet<WebSocket>();
// Signed-in sockets whose server accepts `auth.refresh`.
const authRefreshSockets = new WeakSet<WebSocket>();
// The token swap in flight on each socket, the newest token waiting behind it,
// and how many swaps in a row the server refused.
const tokenSwaps = new WeakMap<WebSocket, TokenSwap>();
// A socket that has not answered a swap by then is dead, even if it looks open.
const TOKEN_SWAP_REPLY_MS = 10_000;
const MAX_TOKEN_SWAP_FAILURES = 3;
// Sockets the server closed because it could not check the session just then.
const unavailableSockets = new WeakSet<WebSocket>();
export type QueryMetadata = {
    authChanged?: boolean;
    connectionChanged?: boolean;
    error?: Error;
    invalidation: boolean;
};
type QueryListener = (value: unknown, metadata?: QueryMetadata) => void;
/**
 * Turns automatic optimistic updates off for this page, for good. Nothing
 * turns them back on, so no call is ever predicted over writes the page sent
 * while they were off.
 */
export function disableOptimisticUpdates(): void {
    if (!optimisticEnabled)
        return;
    optimisticEnabled = false;
    // Server values skip the layer from now on. Each query shows its newest
    // server value, without predictions, and the layer keeps nothing to show later.
    for (const [subscriptionId, { value, invalidation }] of optimistic.stop()) {
        if (!queryErrors.has(subscriptionId))
            guarded(() => deliverQuery(subscriptionId, value, { invalidation }));
    }
}
function authFingerprint(auth: object) {
    return JSON.stringify(Object.fromEntries(Object.entries(auth)
        .filter(([key]) => key !== "isLoading")
        .sort(([left], [right]) => left.localeCompare(right))));
}
export { subscriptionIdFromWireArgs } from "../subscription.js";
// Single-arg entry point. A query takes at most one argument object, so a lone
// `args` value is wrapped into a one-element wire tuple (and `undefined` becomes
// an empty tuple). The published `useQuery(name, { filter })` pattern relies on
// this, so the signature is stable.
export function querySubscription(name: string, args?: unknown): {
    args: unknown[];
    name: string;
    subscriptionId: string;
} {
    const normalizedArgs = args === undefined ? [] : [args];
    return querySubscriptionTuple(name, normalizedArgs);
}
// Internal positional-tuple entry point. Callers pass the full wire arg array
// verbatim (no wrapping), used by the typed `createClient` to forward a query
// handler's positional args and by `usePaginatedQuery`, which already builds the
// single-element wire array itself.
export function querySubscriptionTuple(name: string, args: unknown[]): {
    args: unknown[];
    name: string;
    subscriptionId: string;
} {
    const wireArgs = cloneJson(args);
    const subscriptionId = subscriptionIdFromWireArgs(name, wireArgs);
    return { args: wireArgs, name, subscriptionId };
}
export function getQueryValue(subscriptionId: string): unknown {
    return queryValues.get(subscriptionId);
}
// True when a query result is CACHED (even a legitimate `null`/`undefined` from a
// `.first()`-style query), so callers can distinguish "no result yet" (loading)
// from "stored null" rather than collapsing both via `?? fallback`.
export function hasQueryValue(subscriptionId: string): boolean {
    return queryValues.has(subscriptionId);
}
export function getQueryError(subscriptionId: string): Error | undefined {
    return queryErrors.get(subscriptionId);
}
export function addQueryListener(subscription: {
    args: unknown[];
    name: string;
    subscriptionId: string;
}, listener: QueryListener): void {
    let listeners = queryListeners.get(subscription.subscriptionId);
    const firstListener = listeners === undefined;
    const newListener = !listeners?.has(listener);
    if (!listeners) {
        listeners = new Set();
        queryListeners.set(subscription.subscriptionId, listeners);
        activeSubscriptions.set(subscription.subscriptionId, subscription);
    }
    listeners.add(listener);
    if (firstListener) {
        clientTimings.subscribed(subscription.subscriptionId);
        send(querySubscribeMessage(subscription));
        if (optimisticEnabled)
            optimistic.watch(subscription);
        return;
    }
    if (newListener) {
        const error = queryErrors.get(subscription.subscriptionId);
        if (error || queryValues.has(subscription.subscriptionId)) {
            listener(queryValues.get(subscription.subscriptionId), {
                ...(error ? { error } : {}),
                invalidation: false
            });
        }
    }
}
export function removeQueryListener(subscriptionId: string, listener: QueryListener): void {
    const listeners = queryListeners.get(subscriptionId);
    listeners?.delete(listener);
    if (listeners?.size === 0) {
        clientTimings.stopQuery(subscriptionId);
        queryListeners.delete(subscriptionId);
        activeSubscriptions.delete(subscriptionId);
        queryErrors.delete(subscriptionId);
        queryValues.delete(subscriptionId);
        queryRequestIds.delete(subscriptionId);
        queryPatchBases.delete(subscriptionId);
        retiredQueryStreams.delete(subscriptionId);
        queryResyncing.delete(subscriptionId);
        versionedQueries.delete(subscriptionId);
        optimistic.unwatch(subscriptionId);
        send({ op: "query.unsubscribe", subscriptionId });
    }
}
// Values come from parsed JSON, so nested objects cannot contain cycles.
function freezeQueryValue(value: unknown) {
    if (value === null || typeof value !== "object")
        return;
    const objects = [value];
    while (objects.length > 0) {
        const current = objects.pop()!;
        Object.freeze(current);
        for (const child of Object.values(current)) {
            if (child !== null && typeof child === "object")
                objects.push(child);
        }
    }
}
// Delivers a server value. The optimistic layer, when on, adds pending predictions.
function emitQuery(subscriptionId: string, value: unknown, metadata: QueryMetadata = { invalidation: false }) {
    if (!queryListeners.has(subscriptionId)) {
        return;
    }
    if (!optimisticEnabled) {
        deliverQuery(subscriptionId, value, metadata);
        return;
    }
    const shown = optimistic.serverValue(subscriptionId, value, metadata.invalidation);
    // The layer holds this value until a predicted call's ack. Nothing changes yet.
    if (shown === HELD)
        return;
    deliverQuery(subscriptionId, shown, metadata);
}
function deliverQuery(subscriptionId: string, value: unknown, metadata: QueryMetadata) {
    const listeners = queryListeners.get(subscriptionId);
    if (!listeners) {
        return;
    }
    if (!metadata.invalidation &&
        !queryErrors.has(subscriptionId) &&
        queryValues.has(subscriptionId) &&
        Object.is(queryValues.get(subscriptionId), value)) {
        return;
    }
    if (process.env.NODE_ENV === "development")
        freezeQueryValue(value);
    queryErrors.delete(subscriptionId);
    queryValues.set(subscriptionId, value);
    for (const listener of listeners) {
        listener(value, metadata);
    }
}
function emitQueryError(subscriptionId: string, message: unknown) {
    const listeners = queryListeners.get(subscriptionId);
    if (!listeners) {
        return;
    }
    clientTimings.stopQuery(subscriptionId);
    if (!retireQueryVersion(subscriptionId))
        requestQuerySnapshot(subscriptionId);
    const error = new Error(typeof message === "string" && message
        ? message
        : "The query failed and the server sent no reason. Read the server-side error with nook logs.");
    queryErrors.set(subscriptionId, error);
    for (const listener of listeners) {
        listener(queryValues.get(subscriptionId), { error, invalidation: false });
    }
}
// After the identity changes, every retained subscription goes back to the
// loading state (`undefined`) until the server refills it for the new user.
export function resetQueryCacheAfterAuthChange(): void {
    resetQueryCache({ authChanged: true });
}
function resetQueryCache(change: Partial<QueryMetadata>) {
    queryErrors.clear();
    queryValues.clear();
    optimistic.reset();
    resetQueryVersions();
    for (const subscription of activeSubscriptions.values()) {
        for (const listener of queryListeners.get(subscription.subscriptionId) ?? []) {
            listener(undefined, {
                ...change,
                invalidation: false
            });
        }
    }
}
function resetQueryVersions() {
    queryRequestIds.clear();
    queryPatchBases.clear();
    retiredQueryStreams.clear();
    queryResyncing.clear();
    versionedQueries.clear();
}
function retireQueryVersion(subscriptionId: string): boolean {
    const version = queryPatchBases.get(subscriptionId)?.version;
    if (!version)
        return true;
    let streams = retiredQueryStreams.get(subscriptionId);
    if (!streams) {
        streams = new Set();
        retiredQueryStreams.set(subscriptionId, streams);
    }
    if (streams.size >= MAX_RETIRED_QUERY_STREAMS && !streams.has(version.stream))
        return false;
    streams.add(version.stream);
    queryPatchBases.delete(subscriptionId);
    return true;
}
function rememberQueryRequest(message: QuerySubscribeMessage) {
    const subscriptionId = subscriptionIdFromWireArgs(message.name, message.args);
    if (!activeSubscriptions.has(subscriptionId) || typeof message.id !== "number")
        return;
    queryRequestIds.set(subscriptionId, message.id);
    queryPatchBases.delete(subscriptionId);
    retiredQueryStreams.delete(subscriptionId);
}
// One fresh subscription repairs a missing base. Ignore further patches until
// its full snapshot arrives, including delayed frames from the old request.
function requestQuerySnapshot(subscriptionId: string) {
    const subscription = activeSubscriptions.get(subscriptionId);
    if (!subscription || queryResyncing.has(subscriptionId) || !queryRequestIds.has(subscriptionId))
        return;
    queryResyncing.add(subscriptionId);
    queryPatchBases.delete(subscriptionId);
    queryValues.delete(subscriptionId);
    queryErrors.delete(subscriptionId);
    optimistic.forgetBase(subscriptionId);
    send(querySubscribeMessage(subscription));
    for (const listener of queryListeners.get(subscriptionId) ?? []) {
        listener(undefined, { invalidation: false });
    }
}
function replayQuerySubscriptions(currentSocket: WebSocket) {
    for (const subscription of activeSubscriptions.values()) {
        const message = querySubscribeMessage(subscription);
        rememberQueryRequest(message);
        currentSocket.send(JSON.stringify(message));
        if (optimisticEnabled)
            optimistic.watch(subscription);
    }
}
function rejectPendingRequests(error: Error, requestSocket?: WebSocket) {
    for (const [id, handlers] of pending) {
        if (requestSocket && handlers.socket !== requestSocket) {
            continue;
        }
        pending.delete(id);
        handlers.reject(error);
    }
}
export function resetConnectionRecovery(): void {
    handshakeFailures = 0;
}
function recoverSession(message: string) {
    // Fail queued writes first, so no freed slot sends one under the failed session.
    failQueuedWrites(NOT_SENT_SESSION);
    rejectPendingRequests(new Error(message));
    void recheckAuthAfterDisconnect();
}
function retryHandshake(currentSocket: WebSocket, message: string) {
    rejectPendingRequests(new Error(message));
    handshakeFailures += 1;
    if (handshakeFailures === 1) {
        void checkSessionAfterHandshakeFailure();
        return;
    }
    window.setTimeout(() => {
        if (socket !== currentSocket) {
            return;
        }
        socket = null;
        void connect();
    }, reconnectDelayMs(handshakeFailures - 2));
}
let reconnectScheduled = false;
/**
 * Tries the connection again after the usual backoff. Many callers can ask at
 * once, for example every query of a page, so only one retry waits at a time.
 */
export function reconnectLater(): void {
    if (reconnectScheduled) {
        return;
    }
    reconnectScheduled = true;
    window.setTimeout(() => {
        reconnectScheduled = false;
        if (socket && socket.readyState !== WebSocket.CLOSED && socket.readyState !== WebSocket.CLOSING) {
            return;
        }
        void connect();
    }, reconnectDelayMs(reconnectAttempts++));
}
/**
 * Opens the connection now when there is none, instead of waiting out a
 * backoff timer. Background tabs run timers late, so a tab that wakes up
 * should not wait for one.
 */
export function reconnectNow(): void {
    if (socket && socket.readyState !== WebSocket.CLOSED && socket.readyState !== WebSocket.CLOSING) {
        return;
    }
    void connect();
}
/**
 * Gives the open socket a refreshed identity token of the same user, so it
 * keeps working after the old token expires. One swap runs at a time per
 * socket; a newer token waits for it. A server without `auth.refresh` gets a
 * new connection, which reads the new token.
 */
export function refreshSocketToken(token: string): void {
    const current = socket;
    if (!current || current.readyState !== WebSocket.OPEN || waitingForAuth.has(current)) {
        // The next connection reads the new token.
        return;
    }
    if (!authRefreshSockets.has(current)) {
        reconnect();
        return;
    }
    const swap: TokenSwap = tokenSwaps.get(current) ?? { failures: 0 };
    tokenSwaps.set(current, swap);
    if (swap.id !== undefined) {
        swap.next = token;
        return;
    }
    const id = nextRequestId++;
    swap.id = id;
    swap.next = undefined;
    current.send(JSON.stringify({ id, op: "auth.refresh", token }));
    // A laptop that slept can leave a socket that looks open but is gone.
    window.setTimeout(() => {
        if (tokenSwaps.get(current)?.id === id && socket === current) {
            reconnect();
        }
    }, TOKEN_SWAP_REPLY_MS);
}
// The server answered a token swap. A refused swap keeps the old token, which
// still works for a few minutes, so try again later instead of dropping the
// connection and its requests.
function finishTokenSwap(current: WebSocket, ok: boolean) {
    const swap = tokenSwaps.get(current);
    if (!swap) {
        return;
    }
    swap.id = undefined;
    swap.failures = ok ? 0 : swap.failures + 1;
    const next = swap.next ?? (ok ? undefined : storedAuthToken());
    swap.next = undefined;
    if (!next || socket !== current) {
        return;
    }
    if (ok) {
        refreshSocketToken(next);
    }
    else if (swap.failures < MAX_TOKEN_SWAP_FAILURES) {
        window.setTimeout(() => {
            if (socket === current)
                refreshSocketToken(storedAuthToken());
        }, reconnectDelayMs(swap.failures + 2));
    }
}
function refreshPage() {
    if (refreshRequested) {
        return;
    }
    refreshRequested = true;
    window.location.reload();
}
// Builds the wire frame for a query subscription. Only the QuerySubscribeMessage
// fields belong on the wire. Never spread the whole subscription
// object, which would leak the client-only `subscriptionId`. This is the single
// source for initial subscriptions and open/reconnect replay, so both paths
// keep the client-only subscription ID off the wire.
export function querySubscribeMessage(subscription: {
    args: unknown[];
    name: string;
}): QuerySubscribeMessage {
    return { args: subscription.args, id: nextRequestId++, name: subscription.name, op: "query.subscribe", patches: true };
}
// Sends a ClientMessage frame from `_core/protocol.ts` to the server, which
// narrows the same union on its side.
export function send(message: ClientMessage): void {
    const payload = JSON.stringify(message);
    const handlers = typeof message.id === "number" ? pending.get(message.id) : undefined;
    if (socket?.readyState === WebSocket.OPEN && !waitingForAuth.has(socket) && canAccessApp()) {
        if (message.op === "query.subscribe")
            rememberQueryRequest(message);
        if (handlers) {
            handlers.socket = socket;
        }
        socket.send(payload);
        return;
    }
    const revision = connectionRevision;
    if (message.op === "query.subscribe" || message.op === "query.unsubscribe") {
        void connect();
        return;
    }
    void connect()
        .then(async (ws) => {
        if (ws && waitingForAuth.has(ws))
            await waitingForAuth.get(ws);
        if (revision !== connectionRevision) {
            return;
        }
        if (!ws) {
            throw new Error(getAuth().error ?? "Sign in before using this app.");
        }
        if (handlers) {
            if (typeof message.id === "number" && pending.get(message.id) !== handlers) {
                return;
            }
            handlers.socket = ws;
        }
        if (ws.readyState === WebSocket.CLOSED) {
            throw new Error("The Nook connection closed before this request was sent. Try again.");
        }
        if (ws.readyState === WebSocket.OPEN) {
            ws.send(payload);
            return;
        }
        ws.addEventListener("open", () => {
            if (socket === ws &&
                ws.readyState === WebSocket.OPEN &&
                revision === connectionRevision) {
                ws.send(payload);
            }
        }, { once: true });
    })
        .catch((error) => {
        if ("id" in message && typeof message.id === "number") {
            const handlers = pending.get(message.id);
            if (handlers) {
                pending.delete(message.id);
                handlers.reject(error);
            }
        }
    });
}
// Describe requests in flight on this connection. The server serves a few
// dozen messages per connection at once, so the describes after a mount or a
// reconnect wait here and leave room for subscriptions and writes.
const MAX_DESCRIBES_IN_FLIGHT = 8;
let describesInFlight = 0;
let describeConnection = {};
const waitingDescribes: WaitingDescribe[] = [];
/** Starts the next waiting describe that is still wanted. The others fail, unsent. */
function startNextDescribe() {
    for (let next = waitingDescribes.shift(); next; next = waitingDescribes.shift()) {
        if (next.wanted()) {
            next.start();
            return;
        }
        next.fail(new Error("The query is no longer watched."));
    }
}
/** A new connection starts with no describe in flight. Waiting ones were for the old server, so they fail. */
function resetDescribes() {
    describesInFlight = 0;
    describeConnection = {};
    for (const waiting of waitingDescribes.splice(0))
        waiting.fail(new Error("The connection changed."));
}
/** A request that is not a write, so it skips the write queue. `wanted` is checked again if it waits. */
function ask(op: "optimistic.describe", payload: DescribeRequest, wanted: () => boolean = () => true): Promise<unknown> {
    return new Promise((resolve, reject) => {
        const start = () => {
            const connection = describeConnection;
            describesInFlight += 1;
            let ended = false;
            const end = () => {
                if (ended)
                    return;
                ended = true;
                if (connection !== describeConnection)
                    return;
                describesInFlight -= 1;
                startNextDescribe();
            };
            const id = nextRequestId++;
            pending.set(id, {
                resolve: (value) => { end(); resolve(value); },
                reject: (error) => { end(); reject(error); }
            });
            try {
                send({ id, op, ...payload });
            }
            catch (error) {
                pending.delete(id);
                end();
                reject(error);
            }
        };
        if (describesInFlight < MAX_DESCRIBES_IN_FLIGHT)
            start();
        else
            waitingDescribes.push({ start, fail: reject, wanted });
    });
}
// Write queue. The server rejects a write past MAX_IN_FLIGHT_WRITES_PER_CONNECTION
// on one connection, so later writes wait here in call order and go out as
// slots free. A queued write was never sent. When the connection closes, is
// replaced, or its user changes, queued writes fail with an error that says
// so, and are never sent later: a later write must not go out behind a write
// whose result is unknown, or under another user.
//
// The queue is bounded, so a runaway loop fails loudly instead of growing
// memory. Interactive use queues a few writes. Thousands of single-row writes
// belong in one mutation.
export const MAX_QUEUED_WRITES = 1000;
let writesInFlight = 0;
let mutationsInFlight = 0;
// A predicted mutation runs alone among mutations: it starts when no mutation
// is in flight, and no write starts until it ends. So it commits after every
// earlier mutation and before every later write, and its ack settles its
// prediction exactly. An action may still be running: its writes have no
// order with later calls, so a long action does not delay the mutation.
let exclusiveInFlight = false;
const queuedWrites: QueuedWrite[] = [];
function canStartWrite(exclusive: boolean) {
    if (exclusiveInFlight || writesInFlight >= MAX_IN_FLIGHT_WRITES_PER_CONNECTION)
        return false;
    return !exclusive || mutationsInFlight === 0;
}
function startQueuedWrites() {
    while (queuedWrites.length > 0 && canStartWrite(queuedWrites[0].exclusive)) {
        queuedWrites.shift()!.start();
    }
}
function failQueuedWrites(message: string) {
    for (const write of queuedWrites.splice(0))
        write.fail(new Error(message));
}
/**
 * Every queued write was called after every sent write. When the sent writes
 * on a socket lose their results (the socket closes or is replaced), the
 * queue fails too, so no later write goes out behind them.
 */
function failQueueBehind(closing: WebSocket | null) {
    if (closing && [...pending.values()].some((handlers) => handlers.socket === closing)) {
        failQueuedWrites(NOT_SENT_CLOSED);
    }
}
const NOT_SENT_CLOSED = "The Nook connection closed before this write was sent, so the server did not apply it. The client reconnects on its own. Read the current state, then send it again if it still applies.";
/**
 * Runs a prediction hook. Its view updates call app listeners, and a listener
 * that throws must not leak a write slot or leave a call unsettled. The error
 * still surfaces, outside the write path: `reportError` in a browser.
 */
function guarded(hook: () => void) {
    try {
        hook();
    }
    catch (error) {
        if (typeof globalThis.reportError === "function")
            globalThis.reportError(error);
        else
            queueMicrotask(() => {
                throw error;
            });
    }
}
const utf8 = new TextEncoder();
/** True when the frame fits the server's message size limit. */
function fitsInMessage(frame: unknown) {
    const text = JSON.stringify(frame);
    return text.length * 3 <= MAX_CLIENT_MESSAGE_BYTES || utf8.encode(text).length <= MAX_CLIENT_MESSAGE_BYTES;
}
const NOT_SENT_UNCONFIRMED = "This write names a new row that Nook showed before the server created it, and the server did not return that row's id, so the server did not apply this write. Read the current state, then send it again if it still applies. To act on a new row at once, end the mutation that inserts it with `return await ctx.db.<table>.insert(...)`, and no other return.";
const NOT_SENT_USER_CHANGED = "The signed-in user changed before this write was sent, so the server did not apply it. Read the current state before you send it again.";
const NOT_SENT_SESSION = "Nook could not verify the session before this write was sent, so the server did not apply it. Read the current state after the session recovers, then send it again.";
const NOT_SENT_REPLACED = "The Nook connection was replaced before this write was sent, usually because the signed-in user changed, so the server did not apply it. Read the current state on the new connection before you send it again.";
/**
 * Runs a mutation or action. At most MAX_IN_FLIGHT_WRITES_PER_CONNECTION are in
 * flight at once. Later calls wait, and each connection sends writes in call
 * order. The server runs one app's writes one at a time, but writes in flight
 * together can still reach it out of order, so a write that depends on another
 * must await it. A predicted mutation (`prediction`) runs alone, so a write
 * after it never runs before it.
 */
export function request(op: "action.run" | "mutation.run", payload: Record<string, unknown>, prediction?: Prediction): Promise<unknown> {
    const outcome = new Promise((resolve, reject) => {
        // Take the JSON of the arguments now, as a direct send would. A queued
        // write must not pick up later changes to an argument object.
        let body: WriteBody;
        try {
            body = cloneJson(payload) as WriteBody;
        }
        catch (error) {
            reject(error);
            return;
        }
        const exclusive = prediction?.exclusive === true;
        const start = () => {
            // A call that names a predicted new row goes out with the row's server
            // id. With no confirmed id, it does not go out. It takes no write slot.
            try {
                if (Array.isArray(body.args))
                    body = { ...body, args: optimistic.resolve(body.args) };
            }
            catch (error) {
                reject(error instanceof UnconfirmedRow ? new Error(NOT_SENT_UNCONFIRMED) : error);
                return;
            }
            const id = nextRequestId++;
            const mutation = op === "mutation.run";
            writesInFlight += 1;
            if (mutation)
                mutationsInFlight += 1;
            if (exclusive)
                exclusiveInFlight = true;
            // Only a server that offered predictions acks after the refresh. Others
            // get the same frame as before. The page's prediction setting does not
            // change this refresh contract. A frame the field would push past the
            // server's size limit goes without it. Its prediction then stops
            // showing, later ones wait for its ack, and the ack fetches views again.
            let afterRefresh = false;
            if (mutation && optimistic.supported) {
                const extended = { ...body, ackAfterRefresh: true };
                if (fitsInMessage({ id, op, ...extended })) {
                    body = extended;
                    afterRefresh = true;
                }
                else {
                    guarded(() => prediction?.untracked());
                }
            }
            guarded(() => prediction?.prepare(body.args));
            let settled = false;
            let reply: { result: unknown; stale: boolean } | undefined;
            // Every way a write ends (result, error, close, replace) frees its slot once.
            const settle = () => {
                if (settled)
                    return;
                settled = true;
                writesInFlight -= 1;
                if (mutation)
                    mutationsInFlight -= 1;
                if (exclusive)
                    exclusiveInFlight = false;
                // An ack sent before the refresh says nothing about what the queries show yet.
                guarded(() => prediction?.done(reply && !afterRefresh ? { ...reply, stale: true } : reply));
                startQueuedWrites();
            };
            const acked = op === "mutation.run" ? clientTimings.startMutation() : undefined;
            pending.set(id, {
                resolve: (value, stale) => {
                    reply = { result: value, stale: stale === true };
                    settle();
                    acked?.();
                    resolve(value);
                },
                reject: (error) => { settle(); reject(error); }
            });
            try {
                // Mutations and actions use the id to match their server response.
                send({ id, op, ...body } as ClientMessage);
            }
            catch (error) {
                pending.delete(id);
                settle();
                reject(error);
            }
        };
        if (queuedWrites.length === 0 && canStartWrite(exclusive)) {
            start();
        }
        else if (queuedWrites.length >= MAX_QUEUED_WRITES) {
            reject(new Error(`Too many writes are waiting to be sent (max ${MAX_QUEUED_WRITES}). Await earlier writes, or put many rows in one mutation.`));
        }
        else {
            queuedWrites.push({ exclusive, start, fail: reject });
        }
    });
    // A call that ends before it is sent (a full queue, a closed connection)
    // drops its prediction too. `done` runs once however the call ends.
    if (prediction)
        outcome.then(() => guarded(() => prediction.done()), () => guarded(() => prediction.done()));
    return outcome;
}
export async function connect(): Promise<WebSocket | null> {
    const revision = connectionRevision;
    await ensureAuthInitialized();
    // A socket with an expired token would only be rejected. Refresh it first.
    const refresh = await refreshAccountTokenIfNeeded();
    if (revision !== connectionRevision || !canAccessApp() || getAuthResumeStarted()) {
        return null;
    }
    if (refresh === "unavailable") {
        // The sign-in service is out of reach and the token has expired. Try again later.
        reconnectLater();
        return null;
    }
    if (refresh === "rejected") {
        // The account must sign in again.
        void recheckAuthAfterDisconnect();
        return null;
    }
    if (socket && socket.readyState !== WebSocket.CLOSED && socket.readyState !== WebSocket.CLOSING) {
        return socket;
    }
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const url = new URL(`${protocol}//${window.location.host}${basePath()}/__nook/ws`);
    const guestName = currentGuestName();
    if (guestName !== null) {
        url.searchParams.set("nook_guest", guestName);
    }
    const token = storedAuthToken();
    // This replaces a CLOSING or CLOSED socket whose close event may not have
    // arrived yet. Its sent writes can no longer get a result.
    failQueueBehind(socket);
    // A constructor throw (blocked URL, mixed content) must reach the app as a
    // retryable error, not as an unhandled rejection from a floating connect().
    try {
        socket = token ? new WebSocket(url, WEBSOCKET_AUTH_PROTOCOL) : new WebSocket(url);
    }
    catch {
        stopAuthAfterConnectionFailure("The app connection could not be opened. Retry to try again.");
        return null;
    }
    const currentSocket = socket;
    let authReady: (() => void) | undefined;
    if (token) {
        waitingForAuth.set(currentSocket, new Promise((resolve) => { authReady = resolve; }));
        currentSocket.addEventListener("close", () => { authReady?.(); }, { once: true });
    }
    let opened = false;
    // A new server may not support predictions. Its first `auth.result` says.
    resetDescribes();
    optimistic.connect(false);
    if (hasOpenedConnection) {
        // Writes during a disconnect can move page boundaries. A replacement must
        // drop the old query values and pagination cursors before it replays them.
        resetQueryCache({ connectionChanged: true });
    }
    currentSocket.addEventListener("open", () => {
        if (socket !== currentSocket) {
            return;
        }
        opened = true;
        hasOpenedConnection = true;
        stabilizingSocket = currentSocket;
        window.setTimeout(() => {
            if (stabilizingSocket === currentSocket) {
                reconnectAttempts = 0;
            }
        }, STABLE_CONNECTION_MS);
        clientTimings.socketOpened(activeSubscriptions.keys());
        if (token) {
            currentSocket.send(JSON.stringify({ op: "auth.connect", token }));
        }
        else {
            replayQuerySubscriptions(currentSocket);
        }
    });
    currentSocket.addEventListener("message", (event) => {
        if (socket !== currentSocket || currentSocket.readyState === WebSocket.CLOSED || currentSocket.readyState === WebSocket.CLOSING) {
            return;
        }
        // Parse into the ServerMessage union of `_core/protocol.ts`, then dispatch
        // by narrowing on the `op` discriminant, as the server does with a
        // ClientMessage. Unknown ops are ignored.
        let message: ServerMessage;
        try {
            const parsed = JSON.parse(String(event.data));
            if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
                return;
            message = parsed;
        }
        catch {
            return;
        }
        if (message.op === "error" &&
            typeof message.code === "string" &&
            message.code.startsWith("access.")) {
            if (message.code === "access.unavailable") {
                // Nook could not check the session just now. That says nothing about
                // the session, so keep it and reconnect after the close.
                unavailableSockets.add(currentSocket);
                failQueuedWrites(NOT_SENT_CLOSED);
                rejectPendingRequests(new Error(message.error || "Nook could not check the session. Try again."), currentSocket);
                return;
            }
            recoverSession(message.error || "Could not verify your session. Retry to continue.");
            return;
        }
        // The server answers `auth.refresh` with `auth.result` or an error.
        if ((message.op === "auth.result" || message.op === "error") &&
            message.id !== undefined &&
            tokenSwaps.get(currentSocket)?.id === message.id) {
            finishTokenSwap(currentSocket, message.op === "auth.result");
            return;
        }
        switch (message.op) {
            case "auth.result": {
                clientTimings.authResult(currentSocket, message);
                if (getAuthResumeStarted()) {
                    return;
                }
                // The first frame of a connection says whether its server supports predictions.
                const firstFrame = !optimisticSockets.has(currentSocket);
                optimisticSockets.add(currentSocket);
                // The frame is a wire payload. A missing or malformed identity must not
                // become an "accessible" auth with an undefined user ID. A signed-out
                // frame is valid: servers send it when a guest ends or a token dies.
                if (!isAuthIdentity(message.auth) && !isSignedOutAuth(message.auth)) {
                    stopAuthAfterConnectionFailure("Nook returned an invalid session. Retry to continue.");
                    return;
                }
                if (waitingForAuth.has(currentSocket) && message.auth.isSignedIn !== true) {
                    stopAuthAfterConnectionFailure("The server did not accept the signed-in connection. Update the server, then retry.");
                    return;
                }
                const previousFingerprint = authFingerprint(getAuth());
                const previousUserId = getAuth().userId;
                const nextAuth = {
                    ...message.auth,
                    isLoading: false,
                    requireSignIn: getAuth().requireSignIn
                };
                const authenticated = waitingForAuth.delete(currentSocket);
                setAuth(nextAuth);
                if (!nextAuth.isSignedIn) {
                    setAuthToken("");
                }
                // A queued write belongs to the user who made it. Sent writes already ran as that user.
                if (nextAuth.userId !== previousUserId)
                    failQueuedWrites(NOT_SENT_USER_CHANGED);
                // Auth-held subscriptions replay after acceptance. Otherwise the first
                // frame only resets queries for a new user; profile changes alone do
                // not invalidate the starting session's results.
                if (authenticated ||
                    (firstFrame
                        ? nextAuth.userId !== previousUserId
                        : authFingerprint(nextAuth) !== previousFingerprint)) {
                    resetQueryCacheAfterAuthChange();
                    if (canAccessApp() && currentSocket.readyState === WebSocket.OPEN) {
                        replayQuerySubscriptions(currentSocket);
                    }
                }
                if (firstFrame) {
                    resetDescribes();
                    optimistic.connect(message.optimistic === OPTIMISTIC_VERSION);
                    if (message.authRefresh === AUTH_REFRESH_VERSION)
                        authRefreshSockets.add(currentSocket);
                }
                // A refresh during the handshake left this socket with the older token.
                if (authenticated && storedAuthToken() && storedAuthToken() !== token) {
                    refreshSocketToken(storedAuthToken());
                }
                authReady?.();
                emitAuth();
                if (!canAccessApp()) {
                    disconnect();
                }
                else {
                    resetConnectionRecovery();
                }
                return;
            }
            case "query.result": {
                const invalidation = "invalidation" in message && message.invalidation === true;
                const subscriptionId = message.subscriptionId;
                const subscription = activeSubscriptions.get(subscriptionId);
                if (!subscription || (typeof message.name === "string" && message.name !== subscription.name))
                    return;
                const requestId = queryRequestIds.get(subscriptionId);
                if ("version" in message) {
                    if (requestId === undefined)
                        return;
                    if (!isQueryVersion(message.version)) {
                        requestQuerySnapshot(subscriptionId);
                        return;
                    }
                    if (message.version.requestId !== requestId)
                        return;
                    const previous = queryPatchBases.get(subscriptionId)?.version;
                    if (previous?.stream === message.version.stream && message.version.sequence <= previous.sequence)
                        return;
                    const retired = retiredQueryStreams.get(subscriptionId);
                    if (retired?.has(message.version.stream))
                        return;
                    if (previous && previous.stream !== message.version.stream) {
                        if ((retired?.size ?? 0) >= MAX_RETIRED_QUERY_STREAMS) {
                            requestQuerySnapshot(subscriptionId);
                            return;
                        }
                        if (!retireQueryVersion(subscriptionId)) {
                            requestQuerySnapshot(subscriptionId);
                            return;
                        }
                    }
                    queryPatchBases.set(subscriptionId, { value: message.data, version: message.version });
                    versionedQueries.add(subscriptionId);
                }
                else {
                    if (versionedQueries.has(subscriptionId)) {
                        requestQuerySnapshot(subscriptionId);
                        return;
                    }
                    if ("id" in message && typeof message.id === "number" && requestId !== undefined && message.id !== requestId)
                        return;
                    // The app runtime sends full results without a patch base.
                    queryPatchBases.delete(subscriptionId);
                    retiredQueryStreams.delete(subscriptionId);
                }
                queryResyncing.delete(subscriptionId);
                emitQuery(subscriptionId, "version" in message ? structuredClone(message.data) : message.data, { invalidation });
                clientTimings.queryResult(subscriptionId);
                return;
            }
            case "query.patch": {
                const subscriptionId = message.subscriptionId;
                const subscription = activeSubscriptions.get(subscriptionId);
                const requestId = queryRequestIds.get(subscriptionId);
                if (!subscription || requestId === undefined || message.name !== subscription.name)
                    return;
                if (!isQueryVersion(message.version) || !isQueryVersion(message.base) || message.invalidation !== true) {
                    requestQuerySnapshot(subscriptionId);
                    return;
                }
                if (message.version.requestId !== requestId || queryResyncing.has(subscriptionId))
                    return;
                if (retiredQueryStreams.get(subscriptionId)?.has(message.version.stream))
                    return;
                const base = queryPatchBases.get(subscriptionId);
                const previous = base?.version;
                if (previous?.stream === message.version.stream && message.version.sequence <= previous.sequence)
                    return;
                if (!base || !previous ||
                    previous.requestId !== message.base.requestId || previous.stream !== message.base.stream || previous.sequence !== message.base.sequence ||
                    message.version.requestId !== message.base.requestId || message.version.stream !== message.base.stream ||
                    message.version.sequence !== message.base.sequence + 1) {
                    requestQuerySnapshot(subscriptionId);
                    return;
                }
                const result = applyQueryPatch(base.value, message.operations);
                if (!result.ok) {
                    requestQuerySnapshot(subscriptionId);
                    return;
                }
                queryPatchBases.set(subscriptionId, { value: result.value, version: message.version });
                emitQuery(subscriptionId, structuredClone(result.value), { invalidation: true });
                return;
            }
            case "query.error": {
                const subscriptionId = message.subscriptionId;
                if ("requestId" in message && message.requestId !== queryRequestIds.get(subscriptionId))
                    return;
                // A failed query stops supplying rows to predictions until its next value.
                optimistic.forgetBase(subscriptionId);
                emitQueryError(subscriptionId, message.error);
                return;
            }
            case "refresh": {
                refreshPage();
                return;
            }
            case "mutation.result":
            case "optimistic.result":
            case "action.result":
            case "query.unsubscribe.result":
            case "error": {
                const id = message.id;
                if (typeof id !== "number") {
                    return;
                }
                if (!pending.has(id)) {
                    // Admission can fail before the server creates a query registration.
                    if (message.op === "error") {
                        for (const [subscriptionId, requestId] of queryRequestIds) {
                            if (requestId === id) {
                                emitQueryError(subscriptionId, message.error);
                                break;
                            }
                        }
                    }
                    return;
                }
                const handlers = pending.get(id)!;
                pending.delete(id);
                if (message.ok) {
                    handlers.resolve("result" in message ? message.result : undefined, message.op === "mutation.result" && message.stale === true);
                }
                else {
                    handlers.reject(new Error(message.error ?? "The request failed and the server sent no reason. Read the server-side error with nook logs."));
                }
                return;
            }
        }
    });
    currentSocket.addEventListener("close", (event) => {
        // Fail queued writes before the sent writes settle, so no freed slot
        // sends one on the next connection.
        if (socket === currentSocket)
            failQueuedWrites(NOT_SENT_CLOSED);
        else
            failQueueBehind(currentSocket);
        // connect() can replace a CLOSING socket before its close event arrives.
        // Settle that socket's requests without touching work on the replacement.
        rejectPendingRequests(new Error(opened
            ? "The Nook connection closed before this request finished, so its result is unknown: the server may have applied it. The client reconnects on its own, so read the current state before you send it again."
            : "The app connection could not be opened."), currentSocket);
        tokenSwaps.delete(currentSocket);
        if (socket !== currentSocket) {
            return;
        }
        resetQueryVersions();
        if (stabilizingSocket === currentSocket) {
            stabilizingSocket = null;
        }
        if (event.code === 1008 && !unavailableSockets.has(currentSocket)) {
            recoverSession("The app connection ended. Retry to check your session.");
            return;
        }
        if (!opened) {
            retryHandshake(currentSocket, "The app connection could not be opened.");
            return;
        }
        clientTimings.socketClosed();
        window.setTimeout(() => {
            if (socket !== currentSocket) {
                return;
            }
            socket = null;
            void connect();
        }, reconnectDelayMs(reconnectAttempts++));
    });
    return socket;
}
export function disconnect(): void {
    connectionRevision += 1;
    failQueuedWrites(NOT_SENT_REPLACED);
    resetQueryVersions();
    // The close handler skips a replaced socket, so clear the marker here.
    stabilizingSocket = null;
    rejectPendingRequests(new Error("The Nook connection was replaced before this request finished, usually because the signed-in user changed, so its result is unknown. Read the current state on the new connection before you send it again."));
    if (socket && socket.readyState !== WebSocket.CLOSED && socket.readyState !== WebSocket.CLOSING) {
        socket.close();
    }
    socket = null;
}
export function reconnect(): void {
    disconnect();
    void connect();
}
/**
 * Runs a mutation. The promise settles on the server's answer, after the
 * caller's queries show the write. With optimistic updates on, the views that
 * its write program changes show the predicted rows at once, and the answer
 * replaces the prediction with the server's rows in one step.
 */
export function runMutation(name: string, args: unknown[]): Promise<unknown> {
    // The server gets JSON of the args at call time. Predict from the same
    // value, so a later change to an argument object changes neither.
    let sent: unknown[];
    try {
        sent = cloneJson(args);
    }
    catch (error) {
        // Keep the promise contract of `request`: bad arguments reject, never throw.
        return Promise.reject(error);
    }
    const prediction = optimisticEnabled ? optimistic.predict(name, sent, getAuth()) : null;
    return request("mutation.run", { name, args: sent }, prediction ?? undefined);
}
/** Fetches a mutation's write program before its first call. */
export function prefetchMutation(name: string): void {
    if (optimisticEnabled)
        optimistic.prefetch(name);
}
