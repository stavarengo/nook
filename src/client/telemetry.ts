// Field timings: how long real users wait, measured in this browser.
//
// The SDK keeps one histogram per timing kind, with the bucket bounds from
// core, and sends the bucket counts to the server over the app socket. It
// sends only counts: no query names, args, data, URLs, or user IDs. It sends
// FLUSH_INTERVAL_MS after a new sample, and when the page is hidden or closed,
// but at most once per CLIENT_TIMINGS_MIN_GAP_MS on one socket. It sends
// nothing when there is no new sample.
//
// The server opts in to timings in its first auth.result frame.
// A sample is dropped when the page was hidden at any time while it ran,
// because hidden pages run slower.
import { CLIENT_TIMINGS_MAX_COUNT, CLIENT_TIMINGS_MIN_GAP_MS, CLIENT_TIMINGS_VERSION, TIMING_BUCKET_BOUNDS_MS, type AuthResultMessage, type ClientTimingKind, type ClientTimingsMessage } from "../_core/index.js";
const FLUSH_INTERVAL_MS = 30_000;
const BUCKET_COUNT = TIMING_BUCKET_BOUNDS_MS.length + 1;
type TimingSocket = Pick<WebSocket, "readyState" | "send">;
type TimingMark = {
    at: number;
    epoch: number;
};
/**
 * Creates the timing recorder. The transport calls its hooks. It reads
 * `window` and `document` once, to listen for input, hidden pages, and
 * `pagehide`. Tests pass `now`. A host without `performance`, such as a test
 * shim, gets NaN durations, so it records and sends nothing.
 */
export function createClientTimings({ now = () => (typeof performance === "undefined" ? Number.NaN : performance.now()) }: {
    now?: () => number;
} = {}): {
    /** Sends on `socket` from now on if its server accepts timings. */
    authResult(socket: TimingSocket, message: AuthResultMessage): void;
    /** A query got its first listener. */
    subscribed(subscriptionId: string): void;
    stopQuery: (subscriptionId: string) => void;
    /** A full query result arrived. */
    queryResult(subscriptionId: string): void;
    /** Starts one mutation. Call the result when the mutation succeeds. */
    startMutation(): () => void;
    /** An open socket closed and the transport will reconnect. */
    socketClosed(): void;
    /** A socket opened with these active queries. */
    socketOpened(subscriptionIds: Iterable<string>): void;
} {
    const counts = new Map<ClientTimingKind, number[]>();
    const firstResults = new Map<string, TimingMark>();
    // Counts visibility changes and `pagehide`. A mark finishes only in its own epoch.
    let epoch = 0;
    // Navigation start. User input first cancels it, as it does for LCP.
    let pageLoad: TimingMark | null = { at: 0, epoch: 0 };
    let reconnect: TimingMark | null = null;
    // Queries that still need a result after a reconnect.
    let resyncing: Set<string> | null = null;
    let target: TimingSocket | null = null;
    let lastSentAt = Number.NEGATIVE_INFINITY;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pageHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";
    const start = (): TimingMark => ({ at: now(), epoch: pageHidden() ? -1 : epoch });
    function finish(kind: ClientTimingKind, mark: TimingMark) {
        const milliseconds = now() - mark.at;
        if (mark.epoch !== epoch || !(milliseconds >= 0))
            return;
        const histogram: number[] = counts.get(kind) ?? new Array(BUCKET_COUNT).fill(0);
        if (histogram.reduce((sum, count) => sum + count, 0) >= CLIENT_TIMINGS_MAX_COUNT)
            return;
        const bucket = TIMING_BUCKET_BOUNDS_MS.findIndex((bound) => milliseconds <= bound);
        histogram[bucket === -1 ? BUCKET_COUNT - 1 : bucket] += 1;
        counts.set(kind, histogram);
        schedule(FLUSH_INTERVAL_MS);
    }
    function schedule(delayMs: number) {
        if (timer !== undefined || target?.readyState !== WebSocket.OPEN)
            return;
        timer = setTimeout(() => {
            timer = undefined;
            flush();
        }, delayMs);
    }
    // Sends all counts in one message when the server accepts them and the gap
    // since the last message has passed. Otherwise the counts wait.
    function flush() {
        if (counts.size === 0 || !target || target.readyState !== WebSocket.OPEN)
            return;
        const wait = lastSentAt + CLIENT_TIMINGS_MIN_GAP_MS - now();
        if (wait > 0) {
            clearTimeout(timer);
            timer = undefined;
            schedule(wait);
            return;
        }
        const message: ClientTimingsMessage = { op: "client.timings", timings: Object.fromEntries(counts) };
        target.send(JSON.stringify(message));
        counts.clear();
        lastSentAt = now();
        clearTimeout(timer);
        timer = undefined;
    }
    function onHidden() {
        epoch += 1;
        flush();
    }
    function endResync() {
        reconnect = null;
        resyncing = null;
    }
    // Stops timing a query that lost its listeners or failed. A resync that
    // waits for it cannot finish, so it is dropped too.
    function stopQuery(subscriptionId: string) {
        firstResults.delete(subscriptionId);
        if (resyncing?.has(subscriptionId))
            endResync();
    }
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
        if (pageHidden())
            epoch = 1;
        document.addEventListener("visibilitychange", () => {
            if (pageHidden())
                onHidden();
            else
                epoch += 1;
        });
    }
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        window.addEventListener("pagehide", onHidden);
        const stopPageLoad = () => {
            pageLoad = null;
        };
        window.addEventListener("pointerdown", stopPageLoad, { capture: true, once: true });
        window.addEventListener("keydown", stopPageLoad, { capture: true, once: true });
    }
    return {
        /** Sends on `socket` from now on if its server accepts timings. */
        authResult(socket, message) {
            if (message.clientTimings !== CLIENT_TIMINGS_VERSION)
                return;
            // The server keeps the gap per socket, so a new socket can send at once.
            if (target !== socket)
                lastSentAt = Number.NEGATIVE_INFINITY;
            target = socket;
            if (counts.size > 0)
                schedule(FLUSH_INTERVAL_MS);
        },
        /** A query got its first listener. */
        subscribed(subscriptionId) {
            firstResults.set(subscriptionId, start());
        },
        stopQuery,
        /** A full query result arrived. */
        queryResult(subscriptionId) {
            if (pageLoad) {
                finish("page_load.first_result", pageLoad);
                pageLoad = null;
            }
            const first = firstResults.get(subscriptionId);
            if (first) {
                firstResults.delete(subscriptionId);
                finish("query.first_result", first);
            }
            if (reconnect && resyncing?.delete(subscriptionId) && resyncing.size === 0) {
                finish("reconnect.resync", reconnect);
                endResync();
            }
        },
        /** Starts one mutation. Call the result when the mutation succeeds. */
        startMutation() {
            const mark = start();
            return () => finish("mutation.ack", mark);
        },
        /** An open socket closed and the transport will reconnect. */
        socketClosed() {
            reconnect ??= start();
            resyncing = null;
        },
        /** A socket opened with these active queries. */
        socketOpened(subscriptionIds) {
            if (!reconnect)
                return;
            resyncing = new Set(subscriptionIds);
            if (resyncing.size === 0)
                endResync();
        }
    };
}
/** The page's recorder. transport.ts calls it. */
export const clientTimings: {
    /** Sends on `socket` from now on if its server accepts timings. */
    authResult(socket: TimingSocket, message: AuthResultMessage): void;
    /** A query got its first listener. */
    subscribed(subscriptionId: string): void;
    stopQuery: (subscriptionId: string) => void;
    /** A full query result arrived. */
    queryResult(subscriptionId: string): void;
    /** Starts one mutation. Call the result when the mutation succeeds. */
    startMutation(): () => void;
    /** An open socket closed and the transport will reconnect. */
    socketClosed(): void;
    /** A socket opened with these active queries. */
    socketOpened(subscriptionIds: Iterable<string>): void;
} = createClientTimings();
