// One app served from one build: its shell, client bundle, auth routes,
// inspection routes, storage, endpoints, and the WebSocket protocol for
// queries, mutations and actions. `nook dev` runs one for the app on disk;
// `nook serve` runs one per deployed app, behind its own host name.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";
import { CausalExecutionOwner } from "../../_core/causal-execution.js";
import { ACTION_TIMEOUT_MS, MAX_IN_FLIGHT_WRITES_PER_CONNECTION, MAX_SUBSCRIPTIONS_PER_CONNECTION, MAX_PENDING_WEBSOCKET_AUTH, MAX_CLIENT_MESSAGE_BYTES, AUTH_REFRESH_VERSION, WEBSOCKET_AUTH_PROTOCOL, WEBSOCKET_AUTH_TIMEOUT_MS, errorMessage, isInspectSystemPath, parseClientFrame, type ToolIr } from "../../_core/index.js";
import { authOutcomeFromUrl as resolveAuthOutcomeFromUrl, authenticateWebSocket, clearGuestSessionCookie, createGuestSession, createSignedOutAuth, hostRequestOrigin, isSameOriginGuestRequest, navigationCarriesGuestCookie, verifyGuestSession, verifyGuestSessionInTransaction } from "../../auth.js";
import { ensureWriter, handleStorageRequest, listAppStorageObjects, parseStorageRoute, StorageError, STORAGE_MAX_FILE_BYTES, STORAGE_MAX_OWNER_BYTES, type StorageProvider } from "../../storage.js";
import { DATABASE_BACKUP_VERSION, DATABASE_EXPORT_CONSISTENCY, DATABASE_EXPORT_ROW_ORDER, DATABASE_EXPORT_TABLE_ORDER, DatabaseExportSchemaChangedError, isDatabaseExportCursorError, scanDatabaseExportPage } from "../../database/export.js";
import { assertTransactionDeadline } from "../../database/store.js";
import type { TableDeletion } from "../../database/schema-change.js";
import type { LogBuffer, StateCell } from "../../runtime.js";
import { subscriptionIdFromWireArgs } from "../../subscription.js";
import { AuthRevisionExhaustedError, emitLocalQueryTerminalError, executeOwnedWithCurrentAuthRevision } from "../auth-revision.js";
import type { AuthChangeBudget, CurrentAuthRevisionOwner } from "../auth-revision.js";
import type { Auth, AuthOutcome, GuestAuth, SignInService } from "../../auth.js";
import type { DatabaseAuthorization } from "../../runtime.js";
import type { AuthRefreshMessage } from "../../_core/protocol.js";
import type { App, AppDefinition } from "../../app-types.js";
import type { ResolvedAppFavicon } from "../../favicon.js";
import { createEndpointRequest, findEndpoint, readRequestBody, RequestBodyTooLargeError, sendEndpointResponse } from "./http-adapters.js";
import { DailyUsageCounter, DEV_APP_LIMITS, devManifest, devUrl, devUsage, type AppDescription } from "./inspect.js";
import { createContext, runAction, runEndpoint, runMutation, runQuery } from "./runners.js";
import { html, isClientShellRequest, sendFaviconResponse } from "./shell.js";

/** What a runtime serves: the app module, its bundles, and the server env its handlers see. */
export type AppBuild = {
    app: App<AppDefinition>;
    builtAt: string;
    clientBundle: Buffer;
    clientBundleHash: string;
    env: Record<string, string>;
    favicon: ResolvedAppFavicon | null;
    /** The server bundle on disk, which the action worker imports. */
    serverOut: string;
    tools: Record<string, ToolIr>;
};

/** Room for actions running at once, shared by the runtimes of one server: an action takes a slot for its run or is refused. */
export type ActionSlots = { take(): boolean; release(): void };

export function actionSlots(limit: number): ActionSlots {
    let used = 0;
    return {
        take() {
            if (used >= limit) {
                return false;
            }
            used += 1;
            return true;
        },
        release() {
            used -= 1;
        }
    };
}

/** Whether a request may read the `/__nook/*` inspection routes. */
export type InspectionAccess = { allowed: true } | { allowed: false; status: 401 | 403; error: string };

export type AppRuntimeOptions = {
    build: AppBuild;
    stateCell: StateCell;
    storage: StorageProvider;
    /** The account that owns the app. Storage keys and the storage quota are per owner. */
    ownerId: string;
    logs: LogBuffer;
    /** The app's canonical origin for a request whose host matched the app. Without it, the Host header names the origin over plain http. */
    origin?: (req: IncomingMessage) => string;
    /** The sign-in service origin, which is also the token issuer. */
    authBaseUrl?: string;
    /** Read when a request needs it, so a service that starts later or stops answering is seen at once. */
    signInService?: () => SignInService;
    /** The identity of a request that carries none. */
    defaultAuth: Auth;
    /** The sign-in providers whose identity tokens this runtime accepts. */
    providers: readonly string[];
    /** Lets `?nook_guest=<name>` choose a guest identity: a local development convenience. */
    allowGuestOverride: boolean;
    /** Sends the stack trace of a failed request in the response body: a local development convenience. */
    exposeErrorDetail: boolean;
    inspection: (req: IncomingMessage) => InspectionAccess;
    /** What the inspection routes report about the app behind this runtime. */
    describe: () => AppDescription;
    /** Extra headers on the app's HTML pages. */
    pageHeaders?: Record<string, string>;
    storageLimits?: { maxFileBytes: number; maxOwnerBytes: number };
    /** Lets a guest session upload files and read its private ones back. Without it, both need a signed-in person. */
    allowGuestUploads?: boolean;
    /** Asked before a request starts a new guest session; false refuses it with 429. Omit to allow every one. */
    admitGuestSession?: (req: IncomingMessage) => boolean;
    /** The environment action workers start with. Omit to inherit this process's. */
    actionEnv?: NodeJS.ProcessEnv;
    /** Omit for no cap on actions running at once. */
    actionSlots?: ActionSlots;
    /** The most queries one connection keeps open. Defaults to MAX_SUBSCRIPTIONS_PER_CONNECTION. */
    maxSubscriptionsPerConnection?: number;
    /** Where a request that failed on the server side is reported, besides the response. */
    onRequestError?: (error: unknown) => void;
};

export type AppRuntime = {
    readonly build: AppBuild;
    readonly logs: LogBuffer;
    readonly stateCell: StateCell;
    readonly usage: DailyUsageCounter;
    request(req: IncomingMessage, res: ServerResponse): Promise<void>;
    upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
    /**
     * Makes `next` the build new requests use and activates its schema. Only
     * after that do reads run the new handlers. If activation fails, the old
     * build stays and the error is thrown.
     */
    replaceBuild(next: AppBuild, deleteTables?: TableDeletion[]): Promise<void>;
    /** Tells every connected browser to reload the app. */
    broadcastRefresh(): void;
    /** Ends running actions and open sockets, and refuses new ones. */
    close(): Promise<void>;
};

type LocalQuery = {
    args: unknown[];
    authChangeBudget: AuthChangeBudget;
    name: string;
    owner: CurrentAuthRevisionOwner;
    subscriptionId: string;
};
type LocalSubscription = {
    actions: Set<AbortController>;
    auth: Auth;
    authRevision: number;
    queries: Map<string, LocalQuery>;
    revalidate: () => Promise<AuthOutcome>;
    revalidationQueue: Promise<void>;
};
// The invalidation generation each open query took when a write committed.
type InvalidationPlan = Map<LocalQuery, number>;
type LocalQueryOptions = {
    commit?: (data: unknown) => void;
    ensureCurrentAuthRevision?: boolean;
    invalidationGeneration?: number;
    onError?: (error: unknown) => void;
    preserveReservedRunner?: boolean;
};
type GuestUpgradeHook = (ctx: unknown, upgrade: {
    guestUserId: string;
    userId: string;
}) => unknown;
class LocalAuthError extends Error {
    statusCode: number;
    constructor(message: string, statusCode: number = 401) {
        super(message);
        this.statusCode = statusCode;
        this.name = "LocalAuthError";
    }
}
const VERIFIER_UNAVAILABLE = "Sign-in verification is temporarily unavailable. Try again.";
function localAuthFingerprint(auth: Auth): string {
    return JSON.stringify(Object.fromEntries(Object.entries(auth).sort(([left], [right]) => left.localeCompare(right))));
}
export function sendJson(ws: WebSocket, message: unknown): void {
    ws.send(JSON.stringify(message));
}
function stableSubscriptionId(name: string, args: unknown[]): string {
    return subscriptionIdFromWireArgs(String(name), args);
}
// A refusal sent before the request's body was read ends the connection, so the client cannot go on sending it.
function closeUnread(req: IncomingMessage, res: ServerResponse): void {
    if (!req.complete && !res.headersSent) {
        res.setHeader("Connection", "close");
    }
}
function mebibytes(bytes: number): string {
    return `${Math.round(bytes / (1024 * 1024))} MiB`;
}
// A service that stands in when no sign-in service can be read, so a token is
// answered as "unavailable" and never as "signed out".
const unavailableSignIn: SignInService = {
    jwks() {
        throw new Error("The sign-in service is not available.");
    },
    checkSession() {
        throw new Error("The sign-in service is not available.");
    }
};

export function createAppRuntime(options: AppRuntimeOptions): AppRuntime {
    const { stateCell, logs, defaultAuth, allowGuestOverride } = options;
    const maxSubscriptions = options.maxSubscriptionsPerConnection ?? MAX_SUBSCRIPTIONS_PER_CONNECTION;
    const storageProvider = options.storage;
    const maxFileBytes = options.storageLimits?.maxFileBytes ?? STORAGE_MAX_FILE_BYTES;
    const maxOwnerBytes = options.storageLimits?.maxOwnerBytes ?? STORAGE_MAX_OWNER_BYTES;
    // `currentBuild` is the build new requests use. `activeBuild` is the build
    // whose schema is active right now. It flips inside the activation step, so
    // an inspection read sees a build, schema, and database that belong together.
    let currentBuild = options.build;
    let activeBuild = currentBuild;
    // Daily `requests` and `mutations` counters for `nook inspect --usage`.
    // Counting only: nothing is rejected on them.
    const usage = new DailyUsageCounter();
    const subscriptions = new Map<WebSocket, LocalSubscription>();
    const inFlightActions = new Set<Promise<void>>();
    const authorizers = new WeakMap<Auth, DatabaseAuthorization>();
    let closing = false;
    const originOf = (req: IncomingMessage) => options.origin?.(req) ?? hostRequestOrigin(req);
    const signInService = () => {
        if (!options.signInService) {
            return undefined;
        }
        try {
            return options.signInService();
        }
        catch {
            return unavailableSignIn;
        }
    };
    const inspectBuild = () => ({
        app: activeBuild.app,
        builtAt: activeBuild.builtAt,
        clientBundleHash: activeBuild.clientBundleHash,
        favicon: activeBuild.favicon,
        tools: activeBuild.tools
    });
    function assertRequestAuth(outcome: AuthOutcome, requireIdentity: boolean = false): void {
        if (outcome.status === "verifier-unavailable") {
            throw new LocalAuthError(VERIFIER_UNAVAILABLE, 503);
        }
        if (outcome.status === "invalid-token") {
            throw new LocalAuthError("The sign-in session is invalid. Sign in again.");
        }
        if (currentBuild.app.auth?.requireSignIn && !outcome.auth.isSignedIn) {
            throw new LocalAuthError("Sign in is required.");
        }
        if (requireIdentity && outcome.auth.userId === null) {
            throw new LocalAuthError("Create a guest session or sign in before connecting.");
        }
    }
    function authorizationFor(auth: Auth): DatabaseAuthorization | undefined {
        return authorizers.get(auth);
    }
    async function resolveLocalAccount(req: IncomingMessage, requestUrl: URL, { acceptAuthorizationHeader = true, acceptUrlToken = false }: {
        acceptAuthorizationHeader?: boolean;
        acceptUrlToken?: boolean;
    } = {}): Promise<AuthOutcome> {
        const url = new URL(requestUrl);
        const tokens = url.searchParams.getAll("nook_token");
        const headerToken = req.headers["x-nook-token"];
        if (headerToken !== undefined) {
            if (typeof headerToken !== "string") {
                return { auth: createSignedOutAuth(), status: "invalid-token" };
            }
            tokens.push(headerToken);
        }
        const authorization = acceptAuthorizationHeader ? req.headers.authorization : undefined;
        if (authorization !== undefined) {
            const match = /^Bearer\s+(\S+)$/i.exec(authorization);
            if (!match?.[1]) {
                return { auth: createSignedOutAuth(), status: "invalid-token" };
            }
            tokens.push(match[1]);
        }
        if (tokens.some((token) => !token || /\s|,/.test(token) || token !== tokens[0])) {
            return { auth: createSignedOutAuth(), status: "invalid-token" };
        }
        return resolveAuthOutcomeFromUrl({
            acceptUrlToken,
            allowGuestOverride,
            authBaseUrl: options.authBaseUrl,
            defaultAuth,
            onError(error) {
                logs.append("warn", "sign-in verification failed", { error: errorMessage(error) });
            },
            origin: originOf(req),
            providers: options.providers,
            signInService: tokens.length > 0 ? signInService() : undefined,
            token: tokens[0] ?? null,
            url
        });
    }
    async function resolveLocalRequestAuth(req: IncomingMessage, requestUrl: URL, resolveOptions: {
        acceptAuthorizationHeader?: boolean;
        acceptUrlToken?: boolean;
    } = {}): Promise<AuthOutcome> {
        const account = await resolveLocalAccount(req, requestUrl, resolveOptions);
        if (account.status !== "no-token" || account.auth.isGuest) {
            authorizers.set(account.auth, async () => {
                const current = await resolveLocalAccount(req, requestUrl, resolveOptions);
                assertRequestAuth(current);
                if (current.auth.userId !== account.auth.userId) {
                    throw new LocalAuthError("The request identity changed. Try again.");
                }
            });
            return account;
        }
        const scope = { cookie: req.headers.cookie, appId: stateCell.appId, origin: originOf(req) };
        const session = await verifyGuestSession({ ...scope, store: stateCell.store });
        if (session.status !== "missing" && !isSameOriginGuestRequest({ headers: req.headers, origin: scope.origin })) {
            throw new LocalAuthError("Guest requests must come from the app's origin.", 403);
        }
        if (session.status !== "verified") {
            const auth = createSignedOutAuth();
            authorizers.set(auth, async () => assertRequestAuth({ auth, status: "no-token" }));
            return { auth, status: "no-token" };
        }
        authorizers.set(session.auth, async (tx) => {
            const current = await verifyGuestSessionInTransaction({ ...scope, tx });
            if (current.status !== "verified" || current.auth.userId !== session.auth.userId) {
                throw new LocalAuthError("The guest session ended. Reload the app or sign in.");
            }
            assertRequestAuth({ auth: current.auth, status: "no-token" });
        });
        return { auth: session.auth, status: "no-token" };
    }
    async function handleLocalAuthRoute(req: IncomingMessage, res: ServerResponse, requestUrl: URL): Promise<boolean> {
        if (!requestUrl.pathname.startsWith("/__nook/auth/")) {
            return false;
        }
        if (req.method !== "POST") {
            res.writeHead(405, { Allow: "POST" });
            res.end();
            return true;
        }
        const origin = originOf(req);
        if (!isSameOriginGuestRequest({ headers: req.headers, origin })) {
            throw new LocalAuthError("Auth requests must come from the app's origin.", 403);
        }
        const scope = { appId: stateCell.appId, origin };
        const requestScope = { ...scope, cookie: req.headers.cookie };
        const requireSignIn = currentBuild.app.auth?.requireSignIn === true;
        res.setHeader("Cache-Control", "private, no-store");
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        if (requestUrl.pathname === "/__nook/auth/upgrade") {
            const account = await resolveLocalAccount(req, requestUrl);
            if (account.status !== "verified") {
                if (account.status === "verifier-unavailable") {
                    throw new LocalAuthError(VERIFIER_UNAVAILABLE, 503);
                }
                throw new LocalAuthError("Sign in before upgrading a guest session.");
            }
            let body: unknown;
            try {
                body = JSON.parse((await readRequestBody(req, 4096)).toString("utf8"));
            }
            catch {
                throw new LocalAuthError("Guest upgrades require a JSON guestUserId value.", 400);
            }
            if (!body || typeof body !== "object" || Array.isArray(body) || !("guestUserId" in body)) {
                throw new LocalAuthError("Guest upgrades require a JSON guestUserId value.", 400);
            }
            const guestUserId = body.guestUserId;
            if (guestUserId !== null && (typeof guestUserId !== "string" || !guestUserId)) {
                throw new LocalAuthError("guestUserId must be a user ID or null.", 400);
            }
            if (guestUserId === null) {
                res.end(JSON.stringify({ auth: account.auth, upgraded: false }));
                return true;
            }
            if (defaultAuth.isGuest || (allowGuestOverride && (requestUrl.searchParams.has("nook_guest") || requestUrl.searchParams.has("guest")))) {
                throw new LocalAuthError("Development guest identities cannot be upgraded. Reset the development guest first.", 409);
            }
            const deadlineAt = Date.now() + 10_000;
            // Capture before enqueue. A new build is published together with its schema.
            const upgradeBuild = currentBuild;
            const result = await stateCell.serialized(async () => {
                await stateCell.activation;
                assertTransactionDeadline(deadlineAt);
                // Verify after admission, before taking the database write lock.
                const freshAccount = await resolveLocalAccount(req, requestUrl);
                const authorizeAccount = (current: AuthOutcome) => {
                    if (current.status === "verifier-unavailable") {
                        throw new LocalAuthError(VERIFIER_UNAVAILABLE, 503);
                    }
                    if (current.status !== "verified" || current.auth.userId !== account.auth.userId) {
                        throw new LocalAuthError("Sign-in changed before the upgrade. Try again.");
                    }
                    assertRequestAuth(current);
                    assertTransactionDeadline(deadlineAt);
                };
                authorizeAccount(freshAccount);
                return stateCell.store.write(stateCell.appId, { timeoutMs: deadlineAt - Date.now() }, async (tx) => {
                    authorizeAccount(freshAccount);
                    const guest = await verifyGuestSessionInTransaction({ ...requestScope, tx });
                    assertTransactionDeadline(deadlineAt);
                    if (guest.status !== "verified" && guest.status !== "upgraded") {
                        throw new LocalAuthError("The original guest session is no longer available. Your guest data was not transferred.", 409);
                    }
                    if (guest.session.userId !== guestUserId) {
                        throw new LocalAuthError("The guest session changed during sign-in. Your guest data was not transferred.", 409);
                    }
                    if (guest.status === "upgraded") {
                        if (guest.session.upgradedTo !== account.auth.userId) {
                            throw new LocalAuthError("This guest session was already transferred to another account.", 409);
                        }
                        return { changedTables: [], upgraded: false };
                    }
                    const session = stateCell.session();
                    const hook = upgradeBuild.app.auth?.onGuestUpgrade;
                    const hookResult = await session.writeInTransaction(tx, async (db) => {
                        if (typeof hook === "function") {
                            await (hook as GuestUpgradeHook)(createContext({ auth: account.auth, db, env: upgradeBuild.env, logs }), { guestUserId, userId: account.auth.userId });
                        }
                    });
                    assertTransactionDeadline(deadlineAt);
                    const transfer = await session.transferUserReferences(tx, guestUserId, account.auth.userId, { deadlineAt });
                    // Recheck here so local writes roll back if sign-in ends while the hook runs.
                    authorizeAccount(await resolveLocalAccount(req, requestUrl));
                    await tx.updateGuestSession({ ...guest.session, upgradedTo: account.auth.userId });
                    assertTransactionDeadline(deadlineAt);
                    return { changedTables: [...new Set([...hookResult.changedTables, ...transfer.changedTables])], upgraded: true };
                });
            });
            const invalidationPlan = result.upgraded ? invalidateLocalQueries() : undefined;
            res.end(JSON.stringify({ auth: account.auth, upgraded: result.upgraded }));
            if (invalidationPlan) {
                await publishAll(invalidationPlan);
            }
            return true;
        }
        if (requestUrl.pathname === "/__nook/auth/sign-out") {
            const next = requireSignIn || defaultAuth.isGuest || options.admitGuestSession?.(req) === false ? null : createGuestSession(scope);
            await stateCell.serialized(async () => {
                await stateCell.activation;
                await stateCell.store.write(stateCell.appId, {}, async (tx) => {
                    const previous = await verifyGuestSessionInTransaction({ ...requestScope, tx });
                    if (previous.status === "verified") {
                        await tx.updateGuestSession({ ...previous.session, expiresAt: new Date().toISOString() });
                    }
                    if (next) {
                        await tx.insertGuestSession(next.session);
                    }
                });
            });
            res.setHeader("Set-Cookie", next?.cookie ?? clearGuestSessionCookie(scope));
            res.end(JSON.stringify({ auth: next?.auth ?? (!requireSignIn && defaultAuth.isGuest ? defaultAuth : null), requireSignIn }));
            const invalidationPlan = invalidateLocalQueries();
            await publishAll(invalidationPlan);
            return true;
        }
        if (requestUrl.pathname !== "/__nook/auth/session") {
            res.writeHead(404);
            res.end(JSON.stringify({ error: "Unknown auth route." }));
            return true;
        }
        const outcome = await resolveLocalRequestAuth(req, requestUrl);
        if (outcome.status === "invalid-token" || outcome.status === "verifier-unavailable") {
            assertRequestAuth(outcome);
        }
        if (outcome.auth.isSignedIn || (!requireSignIn && outcome.auth.isGuest)) {
            res.end(JSON.stringify({ auth: outcome.auth, requireSignIn }));
            return true;
        }
        if (requireSignIn) {
            res.end(JSON.stringify({ auth: null, requireSignIn }));
            return true;
        }
        const previous = await verifyGuestSession({ ...requestScope, store: stateCell.store });
        if (previous.status === "upgraded") {
            res.end(JSON.stringify({ auth: null, requireSignIn }));
            return true;
        }
        if (options.admitGuestSession?.(req) === false) {
            throw new LocalAuthError("Too many guest sessions were started from this address. Try again later.", 429);
        }
        const next = createGuestSession(scope);
        await stateCell.serialized(async () => {
            await stateCell.activation;
            await stateCell.store.write(stateCell.appId, {}, (tx) => tx.insertGuestSession(next.session));
        });
        res.setHeader("Set-Cookie", next.cookie);
        res.end(JSON.stringify({ auth: next.auth, requireSignIn }));
        return true;
    }
    // The guest session the app page ships with. Null means the client asks the
    // session route.
    async function resolvePageSession(req: IncomingMessage, requestUrl: URL): Promise<{
        auth: GuestAuth | null;
        cookie?: string;
    } | null> {
        if (requestUrl.pathname === "/auth/callback" || (allowGuestOverride && requestUrl.searchParams.has("nook_guest"))) {
            return null;
        }
        if (currentBuild.app.auth?.requireSignIn === true) {
            return { auth: null };
        }
        if (defaultAuth.isGuest) {
            return { auth: defaultAuth };
        }
        if (!navigationCarriesGuestCookie(req.headers)) {
            return null;
        }
        const scope = { appId: stateCell.appId, origin: originOf(req) };
        try {
            const current = await verifyGuestSession({ ...scope, cookie: req.headers.cookie, store: stateCell.store });
            if (current.status === "verified") {
                return { auth: current.auth };
            }
            if (current.status === "upgraded") {
                return { auth: null };
            }
            if (options.admitGuestSession?.(req) === false) {
                return null;
            }
            const next = createGuestSession(scope);
            await stateCell.serialized(async () => {
                await stateCell.activation;
                await stateCell.store.write(stateCell.appId, {}, (tx) => tx.insertGuestSession(next.session));
            });
            return { auth: next.auth, cookie: next.cookie };
        }
        catch (error) {
            logs.append("warn", "page session failed", { error: errorMessage(error) });
            return null;
        }
    }
    async function sendShell(req: IncomingMessage, res: ServerResponse, requestUrl: URL): Promise<void> {
        const session = await resolvePageSession(req, requestUrl);
        res.writeHead(200, {
            ...options.pageHeaders,
            "Cache-Control": "no-store",
            "Content-Type": "text/html; charset=utf-8",
            ...(session?.cookie ? { "Set-Cookie": session.cookie } : {})
        });
        res.end(html(currentBuild.app.name ?? "Nook App", {
            allowGuestOverride,
            authBaseUrl: options.authBaseUrl,
            clientBundleHash: currentBuild.clientBundleHash,
            favicon: currentBuild.favicon,
            requireSignIn: currentBuild.app.auth?.requireSignIn,
            session: session && { auth: session.auth }
        }));
    }
    const removeLocalQuery = (subscription: LocalSubscription, subscriptionId: string) => {
        subscription.queries.get(subscriptionId)?.owner.cancel();
        subscription.queries.delete(subscriptionId);
    };
    const invalidateLocalQueries = () => {
        const plan: InvalidationPlan = new Map();
        for (const subscription of subscriptions.values()) {
            for (const query of subscription.queries.values()) {
                plan.set(query, query.owner.invalidate());
            }
        }
        return plan;
    };
    function sendServerError(res: ServerResponse, error: unknown): void {
        options.onRequestError?.(error);
        if (options.exposeErrorDetail) {
            if (!res.headersSent) {
                res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
            }
            res.end(error instanceof Error ? error.stack : String(error));
            return;
        }
        if (res.headersSent) {
            res.destroy();
            return;
        }
        res.writeHead(500, { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Internal server error." }));
    }
    async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
        try {
            // Only a path is taken, parsed on a placeholder host. Parsing turns "/\host" and "/./\host" into "//host", which against
            // the origin would name another host, and an absolute address would replace the origin.
            const target = req.url?.startsWith("/") ? URL.parse(`http://request.invalid${req.url}`) : null;
            if (!target || target.pathname.startsWith("//")) {
                res.writeHead(400, { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8" });
                res.end(JSON.stringify({ error: "The request path is not valid." }));
                return;
            }
            const requestUrl = new URL(`${target.pathname}${target.search}`, options.origin?.(req) ?? `http://${req.headers.host ?? "localhost"}`);
            if (await handleLocalAuthRoute(req, res, requestUrl)) {
                return;
            }
            // One `requests` unit for every app request, and one `mutations` unit for a
            // writable endpoint, as `/__nook/usage` reports them. The auth routes above
            // are not counted.
            usage.increment("requests");
            if (requestUrl.pathname === "/" || requestUrl.pathname === "/index.html" || requestUrl.pathname === "/auth/callback") {
                await sendShell(req, res, requestUrl);
                return;
            }
            if (currentBuild.favicon &&
                (req.method === "GET" || req.method === "HEAD") &&
                requestUrl.pathname === currentBuild.favicon.routePath &&
                !findEndpoint(currentBuild.app, req.method, requestUrl.pathname)) {
                sendFaviconResponse(req, res, currentBuild.favicon, "no-store");
                return;
            }
            if (requestUrl.pathname === "/client.js") {
                res.writeHead(200, { "Cache-Control": "no-store", "Content-Type": "application/javascript; charset=utf-8" });
                res.end(currentBuild.clientBundle);
                return;
            }
            // Inspection routes. `nook inspect`, `db`, and `logs` read the same paths
            // and JSON shapes from `nook dev` and from a server.
            const sendInspectJson = (status: number, value: unknown) => {
                res.writeHead(status, { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8" });
                res.end(JSON.stringify(value, null, 2));
            };
            if (isInspectSystemPath(requestUrl.pathname)) {
                if (req.method !== "GET" && req.method !== "HEAD") {
                    res.writeHead(405, { Allow: "GET" });
                    res.end();
                    return;
                }
                const access = options.inspection(req);
                if (!access.allowed) {
                    sendInspectJson(access.status, { error: access.error });
                    return;
                }
            }
            if (requestUrl.pathname === "/__nook/manifest") {
                // One snapshot reads the build, the schema, and the database summary
                // together, so a new build cannot land between them.
                const snapshot = await stateCell.snapshot(async () => ({
                    build: inspectBuild(),
                    database: await stateCell.store.inspect(stateCell.appId),
                    databaseManifest: stateCell.manifest()
                }));
                sendInspectJson(200, devManifest({ ...snapshot, description: options.describe(), appId: stateCell.appId }));
                return;
            }
            if (requestUrl.pathname === "/__nook/usage") {
                sendInspectJson(200, await devUsage({ counter: usage, limits: options.describe().limits, stateCell }));
                return;
            }
            if (requestUrl.pathname === "/__nook/url") {
                sendInspectJson(200, devUrl(options.describe().url));
                return;
            }
            if (requestUrl.pathname === "/__nook/logs") {
                sendInspectJson(200, logs.entries.slice(-100));
                return;
            }
            if (requestUrl.pathname === "/__nook/storage") {
                sendInspectJson(200, {
                    configured: true,
                    ...(await listAppStorageObjects(storageProvider, { appId: stateCell.appId, ownerId: options.ownerId }))
                });
                return;
            }
            if (requestUrl.pathname === "/__nook/db/tables") {
                const tables = await stateCell.inspectTables();
                sendInspectJson(200, tables);
                return;
            }
            if (requestUrl.pathname === "/__nook/db") {
                const dump = await stateCell.dump(DEV_APP_LIMITS.rowsReturned);
                sendInspectJson(200, dump);
                return;
            }
            if (requestUrl.pathname === "/__nook/db/export") {
                await sendDatabaseExport(res, requestUrl);
                return;
            }
            const storageRoute = parseStorageRoute(req.method ?? "GET", requestUrl.pathname);
            if (storageRoute) {
                const publicDownload = storageRoute.action === "download" &&
                    storageRoute.visibility === "public" && currentBuild.app.auth?.requireSignIn !== true;
                const outcome = publicDownload
                    ? await resolveLocalAccount(req, requestUrl)
                    : await resolveLocalRequestAuth(req, requestUrl, { acceptUrlToken: storageRoute.action === "download" && storageRoute.visibility === "private" });
                assertRequestAuth(outcome);
                const auth = outcome.auth;
                const publicFlag = requestUrl.searchParams.get("public");
                const storageRequest = {
                    contentType: req.headers["content-type"],
                    appId: stateCell.appId,
                    makePublic: publicFlag === "1" || publicFlag === "true",
                    maxFileBytes,
                    maxOwnerBytes,
                    origin: originOf(req),
                    ownerId: options.ownerId,
                    provider: storageProvider,
                    requester: {
                        email: auth.email,
                        emailVerified: auth.emailVerified,
                        isAuthenticated: auth.isAuthenticated,
                        userId: auth.userId
                    },
                    requireSignedIn: options.allowGuestUploads !== true,
                    requireVerifiedEmail: false,
                    route: storageRoute
                };
                try {
                    let storageBody: Buffer | undefined;
                    if (storageRoute.action === "upload") {
                        // Settled before the body is read, so someone who may not upload cannot make the server hold a file.
                        ensureWriter(storageRequest);
                        try {
                            storageBody = await readRequestBody(req, maxFileBytes);
                        }
                        catch {
                            closeUnread(req, res);
                            res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
                            res.end(JSON.stringify({ error: { code: "too_large", message: `File exceeds the ${mebibytes(maxFileBytes)} limit.` } }));
                            return;
                        }
                    }
                    const runStorage = (resolveUserId?: (userId: string) => Promise<string>) => handleStorageRequest({ ...storageRequest, body: storageBody, resolveUserId });
                    // Public files do not use guest credentials or wait for database writes.
                    const result = publicDownload
                        ? await runStorage()
                        : await stateCell.serialized(async () => {
                            await stateCell.activation;
                            return stateCell.store.write(stateCell.appId, {}, async (tx) => {
                                await authorizationFor(auth)?.(tx);
                                return runStorage((userId: string) => tx.resolveUserId(userId));
                            });
                        });
                    if (currentBuild.app.auth?.requireSignIn) {
                        result.headers = { ...result.headers, "Cache-Control": "private, no-store" };
                    }
                    if (result.body) {
                        res.writeHead(result.status, result.headers ?? {});
                        res.end(Buffer.from(result.body));
                    }
                    else if (result.json !== undefined) {
                        res.writeHead(result.status, { "Content-Type": "application/json; charset=utf-8", ...(result.headers ?? {}) });
                        res.end(JSON.stringify(result.json, null, 2));
                    }
                    else {
                        res.writeHead(result.status, result.headers ?? {});
                        res.end();
                    }
                }
                catch (error) {
                    if (error instanceof StorageError) {
                        if (error.cause !== undefined) {
                            logs.append("error", "storage provider error", { error: errorMessage(error.cause) });
                        }
                        closeUnread(req, res);
                        res.writeHead(error.status, { "Content-Type": "application/json; charset=utf-8" });
                        res.end(JSON.stringify({ error: { code: error.code, message: error.message } }));
                        return;
                    }
                    throw error;
                }
                return;
            }
            const endpoint = findEndpoint(currentBuild.app, req.method, requestUrl.pathname);
            if (endpoint) {
                const outcome = await resolveLocalRequestAuth(req, requestUrl, { acceptAuthorizationHeader: false });
                assertRequestAuth(outcome);
                const auth = outcome.auth;
                if (!endpoint.readOnly) {
                    usage.increment("mutations");
                }
                const body = await readRequestBody(req);
                const endpointUrl = new URL(requestUrl);
                endpointUrl.searchParams.delete("nook_token");
                const endpointHeaders = { ...req.headers };
                delete endpointHeaders["x-nook-token"];
                const cookies = req.headers.cookie?.split(";").filter((entry) => !/^(?:__(?:Host|Secure)-)?nook_guest_[a-f0-9]+$/.test(entry.trim().split("=", 1)[0])).join(";");
                if (cookies) {
                    endpointHeaders.cookie = cookies;
                }
                else {
                    delete endpointHeaders.cookie;
                }
                const endpointRequest = createEndpointRequest({
                    body,
                    headers: endpointHeaders,
                    method: req.method,
                    url: endpointUrl
                });
                const { result: response } = await runEndpoint({
                    app: currentBuild.app,
                    auth,
                    authorize: authorizationFor(auth),
                    endpoint,
                    env: currentBuild.env,
                    logs,
                    request: endpointRequest,
                    stateCell
                });
                if (currentBuild.app.auth?.requireSignIn || auth.userId !== null) {
                    for (const header of Object.keys(response.headers)) {
                        if (["cache-control", "cdn-cache-control", "surrogate-control", "vercel-cdn-cache-control", "cloudflare-cdn-cache-control"].includes(header.toLowerCase())) {
                            delete response.headers[header];
                        }
                    }
                    response.headers["Cache-Control"] = "private, no-store";
                }
                const invalidationPlan = endpoint.readOnly ? undefined : invalidateLocalQueries();
                sendEndpointResponse(res, response);
                if (invalidationPlan) {
                    await publishAll(invalidationPlan);
                }
                return;
            }
            if (isClientShellRequest(req, requestUrl.pathname)) {
                await sendShell(req, res, requestUrl);
                return;
            }
            res.writeHead(404);
            res.end("Not found");
        }
        catch (error) {
            closeUnread(req, res);
            if (error instanceof RequestBodyTooLargeError && !res.headersSent) {
                res.writeHead(413, { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8" });
                res.end(JSON.stringify({ error: `The request body is larger than the ${mebibytes(error.maxBytes)} limit.` }));
                return;
            }
            if (error instanceof LocalAuthError && !res.headersSent) {
                res.writeHead(error.statusCode, { "Cache-Control": "private, no-store", "Content-Type": "application/json; charset=utf-8" });
                res.end(JSON.stringify({ error: error.message }));
                return;
            }
            sendServerError(res, error);
        }
    }
    async function sendDatabaseExport(res: ServerResponse, requestUrl: URL): Promise<void> {
        const responseHeaders = {
            "Cache-Control": "private, no-store",
            "Content-Type": "application/json; charset=utf-8"
        };
        res.setHeader("Cache-Control", responseHeaders["Cache-Control"]);
        let metadata: {
            appId: string;
            schemaHash: string;
            tables: string[];
        };
        try {
            metadata = await stateCell.snapshot(async () => {
                const manifest = stateCell.manifest();
                const activeSchemaHash = await stateCell.store.read(stateCell.appId, (tx) => {
                    if (typeof tx.schemaHash !== "function") {
                        throw new Error("Database store does not support export schema validation.");
                    }
                    return tx.schemaHash();
                });
                if (activeSchemaHash !== manifest.schemaHash) {
                    throw new DatabaseExportSchemaChangedError();
                }
                return { appId: stateCell.appId, schemaHash: manifest.schemaHash, tables: stateCell.listTables() };
            });
        }
        catch (error) {
            if (error instanceof DatabaseExportSchemaChangedError) {
                res.writeHead(409, responseHeaders);
                res.end(JSON.stringify({ error: error.message }));
                return;
            }
            throw error;
        }
        const tableName = requestUrl.searchParams.get("table");
        if (!tableName) {
            res.writeHead(200, responseHeaders);
            res.end(JSON.stringify({
                consistency: DATABASE_EXPORT_CONSISTENCY,
                appId: metadata.appId,
                nookBackup: DATABASE_BACKUP_VERSION,
                ordering: {
                    rows: DATABASE_EXPORT_ROW_ORDER,
                    tables: DATABASE_EXPORT_TABLE_ORDER
                },
                schemaHash: metadata.schemaHash,
                tables: metadata.tables
            }));
            return;
        }
        if (requestUrl.searchParams.get("schemaHash") !== metadata.schemaHash) {
            res.writeHead(409, responseHeaders);
            res.end(JSON.stringify({ error: "Database schema changed during export." }));
            return;
        }
        if (!metadata.tables.includes(tableName)) {
            res.writeHead(404, responseHeaders);
            res.end(JSON.stringify({ error: `Unknown table: ${tableName}` }));
            return;
        }
        try {
            const page = await stateCell.snapshot(async () => {
                if (stateCell.manifest().schemaHash !== metadata.schemaHash) {
                    throw new DatabaseExportSchemaChangedError();
                }
                return scanDatabaseExportPage(stateCell.store, {
                    cursor: requestUrl.searchParams.get("cursor"),
                    cursorSecret: stateCell.cursorSecret,
                    appId: stateCell.appId,
                    limit: requestUrl.searchParams.get("limit"),
                    schemaHash: metadata.schemaHash,
                    tableName
                });
            });
            res.writeHead(200, responseHeaders);
            res.end(JSON.stringify(page));
        }
        catch (error) {
            if (isDatabaseExportCursorError(error)) {
                res.writeHead(400, responseHeaders);
                res.end(JSON.stringify({ error: error.message }));
                return;
            }
            if (error instanceof DatabaseExportSchemaChangedError) {
                res.writeHead(409, responseHeaders);
                res.end(JSON.stringify({ error: error.message }));
                return;
            }
            throw error;
        }
    }
    const wss = new WebSocketServer({ maxPayload: MAX_CLIENT_MESSAGE_BYTES, noServer: true });
    // A sign-in service that cannot answer leaves the socket's identity as it was
    // and fails the message in hand, so an outage never reads as a sign-out.
    async function revalidateLocalAuth(ws: WebSocket, subscription: LocalSubscription): Promise<boolean> {
        let changed = false;
        const operation = subscription.revalidationQueue.catch(() => undefined).then(async () => {
            const outcome = await subscription.revalidate();
            if (outcome.status === "verifier-unavailable") {
                throw new LocalAuthError(VERIFIER_UNAVAILABLE, 503);
            }
            const nextAuth = outcome.auth;
            if (subscriptions.get(ws) !== subscription) {
                return;
            }
            if (localAuthFingerprint(nextAuth) === localAuthFingerprint(subscription.auth)) {
                return;
            }
            subscription.auth = nextAuth;
            subscription.authRevision += 1;
            changed = true;
            sendJson(ws, { op: "auth.result", auth: subscription.auth });
            if (!nextAuth.isSignedIn) {
                for (const action of subscription.actions) {
                    action.abort(new Error("The sign-in session changed."));
                }
            }
        });
        subscription.revalidationQueue = operation.then(() => undefined, () => undefined);
        await operation;
        return changed;
    }
    /**
     * Swaps the identity token of an open signed-in socket for a newer token of
     * the same user (`auth.refresh`). It runs in the socket's revalidation queue.
     * A rejected token leaves the old one in place and the socket open.
     */
    async function refreshLocalToken(ws: WebSocket, req: IncomingMessage, subscription: LocalSubscription, message: AuthRefreshMessage): Promise<void> {
        const operation = subscription.revalidationQueue.catch(() => undefined).then(async () => {
            const previous = req.headers["x-nook-token"];
            if (typeof previous !== "string" || !subscription.auth.isSignedIn) {
                return "Only a signed-in connection can refresh its token.";
            }
            req.headers["x-nook-token"] = message.token;
            const outcome = await subscription.revalidate().catch(() => null);
            if (outcome?.status !== "verified" || outcome.auth.userId !== subscription.auth.userId) {
                req.headers["x-nook-token"] = previous;
                return outcome && outcome.status !== "verifier-unavailable" ? "The new token was not accepted." : "Could not check the new token. Try again.";
            }
            return undefined;
        });
        subscription.revalidationQueue = operation.then(() => undefined, () => undefined);
        const error = await operation;
        if (subscriptions.get(ws) !== subscription) {
            return;
        }
        const id = message.id === undefined ? {} : { id: message.id };
        sendJson(ws, error ? { error, ...id, ok: false, op: "error" } : { auth: subscription.auth, ...id, ok: true, op: "auth.result" });
    }
    async function runCurrentLocalQuery(subscription: LocalSubscription, query: LocalQuery, queryOptions: LocalQueryOptions = {}): Promise<void> {
        await executeOwnedWithCurrentAuthRevision<Auth, unknown>({
            commit: queryOptions.commit,
            authChangeBudget: query.authChangeBudget,
            execute: (auth) => {
                assertRequestAuth({ auth, status: "no-token" }, true);
                return runQuery({
                    app: currentBuild.app,
                    stateCell,
                    auth,
                    authorize: authorizationFor(auth),
                    logs,
                    env: currentBuild.env,
                    name: query.name,
                    args: query.args
                });
            },
            ensureCurrentAuthRevision: queryOptions.ensureCurrentAuthRevision,
            onError: queryOptions.onError,
            owner: query.owner,
            invalidationGeneration: queryOptions.invalidationGeneration,
            preserveReservedRunner: queryOptions.preserveReservedRunner,
            snapshot: () => ({ auth: subscription.auth, revision: subscription.authRevision })
        });
    }
    async function refillLocalQueries(ws: WebSocket, subscription: LocalSubscription, excludeSubscriptionId: string | undefined, authChange: boolean = false, invalidationPlan?: InvalidationPlan): Promise<void> {
        for (const query of subscription.queries.values()) {
            if (query.subscriptionId === excludeSubscriptionId) {
                continue;
            }
            // A later subscription reads the committed state and owns its initial reply.
            if (invalidationPlan && !invalidationPlan.has(query)) {
                continue;
            }
            try {
                // Each query refill counts as a request.
                usage.increment("requests");
                const invalidationGeneration = invalidationPlan?.get(query);
                await runCurrentLocalQuery(subscription, query, {
                    commit: (data: unknown) => {
                        if (subscriptions.get(ws) !== subscription ||
                            subscription.queries.get(query.subscriptionId) !== query) {
                            return;
                        }
                        sendJson(ws, {
                            op: "query.result",
                            name: query.name,
                            subscriptionId: query.subscriptionId,
                            invalidation: true,
                            data
                        });
                    },
                    ensureCurrentAuthRevision: authChange,
                    invalidationGeneration,
                    preserveReservedRunner: true,
                    onError: (error: unknown) => {
                        const isCurrent = subscriptions.get(ws) === subscription &&
                            subscription.queries.get(query.subscriptionId) === query;
                        if (!isCurrent) {
                            return;
                        }
                        if (error instanceof AuthRevisionExhaustedError) {
                            emitLocalQueryTerminalError({
                                name: query.name,
                                error,
                                isCurrent: () => subscriptions.get(ws) === subscription &&
                                    subscription.queries.get(query.subscriptionId) === query,
                                remove: () => removeLocalQuery(subscription, query.subscriptionId),
                                send: (message) => sendJson(ws, message),
                                subscriptionId: query.subscriptionId
                            });
                            return;
                        }
                        sendJson(ws, {
                            error: errorMessage(error),
                            name: query.name,
                            op: "query.error",
                            subscriptionId: query.subscriptionId
                        });
                    }
                });
            }
            catch {
                // A current error was emitted by onError; stale errors are retried.
            }
        }
    }
    // `skip` is a socket the caller already refreshed with publishSocket.
    async function publishAll(invalidationPlan: InvalidationPlan, skip?: WebSocket): Promise<void> {
        for (const [ws, subscription] of subscriptions) {
            if (ws !== skip) {
                await publishSocket(ws, subscription, invalidationPlan);
            }
        }
    }
    async function publishSocket(ws: WebSocket, subscription: LocalSubscription, invalidationPlan?: InvalidationPlan): Promise<void> {
        try {
            await revalidateLocalAuth(ws, subscription);
        }
        catch (error) {
            if (invalidationPlan) {
                for (const query of subscription.queries.values()) {
                    const generation = invalidationPlan.get(query);
                    if (generation !== undefined) {
                        query.owner.failInvalidation(generation, error);
                    }
                }
            }
            return;
        }
        await refillLocalQueries(ws, subscription, undefined, false, invalidationPlan);
    }
    wss.on("connection", (ws: WebSocket, req: IncomingMessage, auth: Auth, revalidate: () => Promise<AuthOutcome>) => {
        ws.on("error", () => ws.terminate());
        let writesInFlight = 0;
        subscriptions.set(ws, {
            actions: new Set(),
            auth,
            authRevision: 0,
            queries: new Map(),
            revalidate,
            revalidationQueue: Promise.resolve()
        });
        sendJson(ws, { op: "auth.result", auth, ...(auth.isSignedIn ? { authRefresh: AUTH_REFRESH_VERSION } : {}) });
        ws.on("message", async (raw) => {
            const subscription = subscriptions.get(ws);
            let parsed: unknown;
            try {
                parsed = JSON.parse(String(raw));
            }
            catch {
                sendJson(ws, { error: "Invalid JSON message.", op: "error", ok: false });
                return;
            }
            const frame = parseClientFrame(parsed);
            // No timings recorder here. Drop timings frames silently: they get no
            // reply.
            if (frame.kind === "timings") {
                return;
            }
            if (frame.kind === "invalid") {
                sendJson(ws, {
                    error: "Invalid client message.",
                    ...(frame.id === undefined ? {} : { id: frame.id }),
                    op: "error",
                    ok: false
                });
                return;
            }
            const message = frame.message;
            // The usual per-message auth check reads the old token, so a refresh skips it.
            if (message.op === "auth.refresh") {
                if (subscription) {
                    await refreshLocalToken(ws, req, subscription, message);
                }
                return;
            }
            if (closing && message.op === "action.run") {
                sendJson(ws, { id: message.id, error: "Nook server closed.", ok: false, op: "error" });
                return;
            }
            const isWrite = message.op === "mutation.run" || message.op === "action.run";
            if (isWrite && writesInFlight >= MAX_IN_FLIGHT_WRITES_PER_CONNECTION) {
                sendJson(ws, { id: message.id, error: `This connection already has ${MAX_IN_FLIGHT_WRITES_PER_CONNECTION} writes running. Wait for one to finish.`, ok: false, op: "error" });
                return;
            }
            if (isWrite) {
                writesInFlight += 1;
            }
            const actionController = message.op === "action.run" ? new AbortController() : undefined;
            const actionTimeout = actionController
                ? setTimeout(() => actionController.abort(new Error(`Action exceeded ${ACTION_TIMEOUT_MS}ms.`)), ACTION_TIMEOUT_MS)
                : undefined;
            if (actionController) {
                subscription?.actions.add(actionController);
            }
            let settleAction: (() => void) | undefined;
            const actionCompletion = actionController
                ? new Promise<void>((resolveAction) => {
                    settleAction = resolveAction;
                })
                : undefined;
            if (actionCompletion) {
                inFlightActions.add(actionCompletion);
            }
            try {
                if (!subscription) {
                    throw new Error("Nook connection closed.");
                }
                // Every socket message counts as a request, and every mutation.run
                // or action.run as a mutation too.
                usage.increment("requests");
                if (message.op === "mutation.run" || message.op === "action.run") {
                    usage.increment("mutations");
                }
                const authChanged = await revalidateLocalAuth(ws, subscription);
                const incomingSubscriptionId = message.op === "query.subscribe"
                    ? stableSubscriptionId(message.name, Array.isArray(message.args) ? message.args : [])
                    : undefined;
                if (authChanged && message.op !== "mutation.run" && message.op !== "action.run") {
                    if (message.op === "query.unsubscribe") {
                        removeLocalQuery(subscription, String(message.subscriptionId ?? ""));
                    }
                    await refillLocalQueries(ws, subscription, incomingSubscriptionId, true);
                }
                if (message.op !== "auth.get" && message.op !== "query.unsubscribe") {
                    assertRequestAuth({ auth: subscription.auth, status: "no-token" }, true);
                }
                switch (message.op) {
                    case "auth.get": {
                        sendJson(ws, { id: message.id, op: "auth.result", ok: true, auth: subscription.auth });
                        return;
                    }
                    case "query.subscribe": {
                        const request = message;
                        const args = Array.isArray(request.args) ? request.args : [];
                        const subscriptionId = stableSubscriptionId(request.name, args);
                        if (!subscription.queries.has(subscriptionId) && subscription.queries.size >= maxSubscriptions) {
                            sendJson(ws, { id: request.id, error: `This connection already has ${maxSubscriptions} queries open. Close one before opening another.`, ok: false, op: "error" });
                            return;
                        }
                        const querySubscription: LocalQuery = {
                            args,
                            authChangeBudget: { attempts: 0 },
                            name: request.name,
                            owner: new CausalExecutionOwner() as CurrentAuthRevisionOwner,
                            subscriptionId
                        };
                        removeLocalQuery(subscription, subscriptionId);
                        subscription.queries.set(subscriptionId, querySubscription);
                        try {
                            await runCurrentLocalQuery(subscription, querySubscription, {
                                commit: (data: unknown) => {
                                    if (subscription.queries.get(subscriptionId) !== querySubscription) {
                                        return;
                                    }
                                    sendJson(ws, { id: request.id, op: "query.result", ok: true, name: request.name, subscriptionId, data });
                                },
                                onError: (error: unknown) => {
                                    emitLocalQueryTerminalError({
                                        error,
                                        isCurrent: () => subscription.queries.get(subscriptionId) === querySubscription,
                                        name: request.name,
                                        remove: () => removeLocalQuery(subscription, subscriptionId),
                                        requestId: request.id,
                                        send: (response) => sendJson(ws, response),
                                        subscriptionId
                                    });
                                }
                            });
                        }
                        catch {
                            // A current error was emitted by onError; stale errors are retried.
                        }
                        return;
                    }
                    case "query.unsubscribe": {
                        removeLocalQuery(subscription, String(message.subscriptionId ?? ""));
                        sendJson(ws, { id: message.id, op: "query.unsubscribe.result", ok: true });
                        return;
                    }
                    case "mutation.run": {
                        const { result } = await runMutation({
                            app: currentBuild.app,
                            stateCell,
                            auth: subscription.auth,
                            authorize: authorizationFor(subscription.auth),
                            logs,
                            env: currentBuild.env,
                            name: message.name,
                            args: message.args ?? []
                        });
                        const invalidationPlan = invalidateLocalQueries();
                        // Answer after the caller's refreshed queries
                        // go out, so a read right after the write (a WebMCP query tool)
                        // sees it. Other sockets refresh after the answer.
                        try {
                            await publishSocket(ws, subscription, invalidationPlan);
                        }
                        finally {
                            sendJson(ws, { id: message.id, op: "mutation.result", ok: true, result });
                        }
                        await publishAll(invalidationPlan, ws);
                        return;
                    }
                    case "action.run": {
                        if (typeof message.name !== "string" ||
                            !message.name ||
                            (message.args !== undefined && !Array.isArray(message.args))) {
                            throw new Error("Actions require a name and an argument array.");
                        }
                        if (options.actionSlots && !options.actionSlots.take()) {
                            throw new Error("The server is running as many actions as it allows. Try again shortly.");
                        }
                        const actionUser = subscription.auth.userId;
                        let result: Awaited<ReturnType<typeof runAction>>;
                        try {
                            result = await runAction({
                                app: currentBuild.app,
                                stateCell,
                                auth: subscription.auth,
                                authorize: authorizationFor(subscription.auth),
                                logs,
                                env: currentBuild.env,
                                name: message.name,
                                args: message.args ?? [],
                                signal: actionController!.signal,
                                serverOut: currentBuild.serverOut,
                                workerEnv: options.actionEnv
                            });
                        }
                        finally {
                            options.actionSlots?.release();
                        }
                        // The worker checked the session only when it started; a session that ended since then gets no result.
                        await revalidateLocalAuth(ws, subscription);
                        if (subscription.auth.userId !== actionUser) {
                            throw new LocalAuthError("The sign-in session ended while the action ran.");
                        }
                        if (subscriptions.get(ws) === subscription) {
                            sendJson(ws, { id: message.id, op: "action.result", ok: true, result });
                        }
                        return;
                    }
                    default:
                        throw new Error(`Unknown operation: ${message.op}`);
                }
            }
            catch (error) {
                if (subscriptions.get(ws) === subscription) {
                    sendJson(ws, {
                        id: message.id,
                        op: "error",
                        ok: false,
                        error: errorMessage(error)
                    });
                }
            }
            finally {
                if (isWrite) {
                    writesInFlight -= 1;
                }
                if (actionTimeout) {
                    clearTimeout(actionTimeout);
                }
                if (actionController) {
                    subscription?.actions.delete(actionController);
                }
                (settleAction as (() => void) | undefined)?.();
                if (actionCompletion) {
                    inFlightActions.delete(actionCompletion);
                }
            }
        });
        ws.on("close", () => {
            const current = subscriptions.get(ws);
            if (current) {
                for (const controller of current.actions) {
                    controller.abort(new Error("Nook connection closed."));
                }
                for (const query of current.queries.values()) {
                    query.owner.cancel();
                }
            }
            subscriptions.delete(ws);
        });
    });
    let pendingWebSocketAuth = 0;
    async function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
        socket.on("error", () => socket.destroy());
        if (closing) {
            socket.destroy();
            return;
        }
        if (pendingWebSocketAuth >= MAX_PENDING_WEBSOCKET_AUTH) {
            socket.destroy();
            return;
        }
        pendingWebSocketAuth += 1;
        const endAdmission = () => socket.destroy();
        socket.once("end", endAdmission);
        const admissionTimer = setTimeout(() => socket.destroy(), WEBSOCKET_AUTH_TIMEOUT_MS);
        admissionTimer.unref();
        try {
            const requestUrl = new URL(req.url ?? "/", "http://nook.local");
            if (requestUrl.pathname !== "/__nook/ws") {
                socket.destroy();
                return;
            }
            if (req.headers.origin !== undefined &&
                !isSameOriginGuestRequest({ headers: req.headers, origin: originOf(req) })) {
                throw new LocalAuthError("WebSocket requests must come from this app.", 403);
            }
            const resolveWebSocketAuth = () => resolveLocalRequestAuth(req, requestUrl);
            if (req.headers["sec-websocket-protocol"] === WEBSOCKET_AUTH_PROTOCOL) {
                if (requestUrl.searchParams.has("nook_token")) {
                    throw new LocalAuthError("URL credentials are not accepted by this protocol.");
                }
                await new Promise<void>((resolve) => {
                    let upgraded = false;
                    const closed = () => { if (!upgraded) resolve(); };
                    socket.once("close", closed);
                    wss.handleUpgrade(req, socket, head, (ws) => {
                        upgraded = true;
                        void authenticateWebSocket(ws, req, async () => {
                            const outcome = await resolveWebSocketAuth();
                            assertRequestAuth(outcome, true);
                            return outcome;
                        }, (outcome) => {
                            if (closing) {
                                ws.terminate();
                                return;
                            }
                            wss.emit("connection", ws, req, outcome.auth, resolveWebSocketAuth);
                        }).finally(() => { socket.off("close", closed); resolve(); });
                    });
                });
                return;
            }
            const outcome = await resolveWebSocketAuth();
            assertRequestAuth(outcome, true);
            if (closing || socket.destroyed) {
                socket.destroy();
                return;
            }
            wss.handleUpgrade(req, socket, head, (ws) => {
                if (closing) {
                    ws.close();
                    return;
                }
                wss.emit("connection", ws, req, outcome.auth, resolveWebSocketAuth);
            });
        }
        catch (error) {
            logs.append("warn", "websocket upgrade failed", { error: errorMessage(error) });
            if (socket.destroyed)
                return;
            const status = error instanceof LocalAuthError ? error.statusCode : 500;
            const reason = status === 503 ? "Service Unavailable" : status === 403 ? "Forbidden" : status === 401 ? "Unauthorized" : "Internal Server Error";
            const rejectionTimer = setTimeout(() => socket.destroy(), WEBSOCKET_AUTH_TIMEOUT_MS);
            rejectionTimer.unref();
            socket.once("close", () => clearTimeout(rejectionTimer));
            socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
        }
        finally {
            clearTimeout(admissionTimer);
            socket.off("end", endAdmission);
            pendingWebSocketAuth -= 1;
        }
    }
    return {
        get build() {
            return currentBuild;
        },
        logs,
        stateCell,
        usage,
        request: handleRequest,
        upgrade(req, socket, head) {
            void handleUpgrade(req, socket, head);
        },
        async replaceBuild(next, deleteTables) {
            const previous = currentBuild;
            currentBuild = next;
            try {
                await stateCell.updateSchema(next.app.schema, () => {
                    activeBuild = next;
                }, deleteTables);
            }
            catch (error) {
                // The old schema is still active, so go back to the build that
                // matches it instead of running new handlers against old tables.
                currentBuild = previous;
                throw error;
            }
        },
        broadcastRefresh() {
            for (const client of wss.clients) {
                sendJson(client, { op: "refresh" });
            }
        },
        async close() {
            closing = true;
            for (const client of wss.clients) {
                for (const controller of subscriptions.get(client)?.actions ?? []) {
                    controller.abort(new Error("Nook server closed."));
                }
                client.close();
            }
            await Promise.allSettled([...inFlightActions]);
            await new Promise<void>((resolveClose) => wss.close(() => resolveClose()));
        }
    };
}
