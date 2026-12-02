import { rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { pathToFileURL } from "node:url";
import { errorMessage, isPlainObject } from "../../_core/index.js";
import type { InspectDomain } from "../../_core/inspection.js";
import { DiagnosticsError, validateDeployPayload } from "../../artifact/index.js";
import type { App, AppDefinition } from "../../app-types.js";
import { createSignedOutAuth } from "../../auth.js";
import { actionSlots, createAppRuntime, type ActionSlots, type AppBuild, type AppRuntime, type InspectionAccess } from "../../cli/dev/app-runtime.js";
import { DestructiveSchemaChangeError, parseTableDeletions, type TableDeletion } from "../../database/schema-change.js";
import { serializeSchema, type Schema } from "../../database/schema.js";
import type { SqliteAppStore } from "../../database/sqlite-store.js";
import type { ResolvedAppFavicon } from "../../favicon.js";
import { withinHandler } from "../../handler-scope.js";
import { LogBuffer, StateCell, type LogEntry } from "../../runtime.js";
import type { StorageProvider } from "../../storage.js";
import { APP_SLUG_PATTERN } from "../config.js";
import { authenticateBearer, mayManageApp, noPrincipalReason, type Principal } from "../credentials.js";
import { HttpError } from "../http.js";
import type { AppHost, AppTarget, PlatformServices } from "../module.js";
import { RateLimiter } from "../rate-limit.js";
import type { AppRecord } from "../stores.js";
import type { ArtifactStore, StagedArtifact, StoredArtifact } from "./artifacts.js";
import { recentAppLogs, type AppLogStore } from "./logs.js";

// Workers start with this and nothing else, so no server setting or secret reaches app code.
const ACTION_WORKER_ENV: NodeJS.ProcessEnv = { NODE_ENV: "production" };
// The app's own page: plugins, a foreign <base> and framing by other sites are off; scripts, styles and fetches stay the app's choice.
const PAGE_HEADERS = { "content-security-policy": "object-src 'none'; base-uri 'none'; frame-ancestors 'self'" };
// Each running action holds a reader for its whole run, so leave room beyond the default.
export const APP_DATABASE_OPTIONS = { maxReaders: 16, readTimeoutMs: 30_000 };
// Guest sessions one client address may start across every app per window. A browser keeps one per app for 30 days.
const GUEST_SESSIONS_PER_ADDRESS = 100;
const GUEST_SESSION_WINDOW_MS = 15 * 60 * 1000;

type Loaded = { runtime: AppRuntime; version: string };

/** A step of the deploy order, named for tests that stop the process between two steps. */
export type DeployStep = "stored" | "intended" | "activated" | "marked";

export type DeployResult = { app: AppRecord; version: string };

function slugBase(name: string): string {
    const base = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32).replace(/-+$/, "");
    return APP_SLUG_PATTERN.test(base) ? base : "app";
}

async function importApp(path: string): Promise<App<AppDefinition>> {
    const module = await import(pathToFileURL(path).href) as { default?: unknown };
    const app = module.default;
    if (!isPlainObject(app) || typeof app.__nookCreateDb !== "function") {
        throw new Error("The server bundle does not default-export an app made with app({...}) from \"nook/server\".");
    }
    return app as unknown as App<AppDefinition>;
}

function closedResponse(res: ServerResponse, app: AppRecord): void {
    const archived = app.status === "archived";
    res.writeHead(archived ? 503 : 410, { "cache-control": "no-store", "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({
        error: archived
            ? "This app is archived. Its owner can bring it back with nook apps restore."
            : "This app was terminated and no longer serves traffic."
    }));
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
}

/**
 * Every deployed app, each in its own runtime on its own database and file
 * prefix. Deploys follow one order (store the artifact, record the intended
 * version, activate its schema, mark it active, tell browsers), and start-up
 * finishes or undoes a deploy a crash left between two of those steps.
 */
export class AppHostService implements AppHost {
    private readonly runtimes = new Map<string, Loaded>();
    // Node never frees an imported module, so each app imports a version's code once and reuses it on every redeploy of it.
    private readonly modules = new Map<string, App<AppDefinition>>();
    private readonly locks = new Map<string, Promise<void>>();
    // The canonical origin of each request in flight, set before the runtime sees it.
    private readonly origins = new WeakMap<IncomingMessage, string>();
    private readonly clients = new WeakMap<IncomingMessage, string>();
    private readonly guestSessions = new RateLimiter({ limit: GUEST_SESSIONS_PER_ADDRESS, windowMs: GUEST_SESSION_WINDOW_MS });
    // One for every app, so the cap holds for the whole server.
    private readonly actionSlots: ActionSlots;
    // Open WebSockets across every app, in all and per client address. An address leaves the map with its last socket.
    private socketsOpen = 0;
    private readonly socketsFrom = new Map<string, number>();
    private closed = false;

    constructor(private readonly deps: {
        services: PlatformServices;
        store: SqliteAppStore;
        files: StorageProvider;
        artifacts: ArtifactStore;
        providers: readonly string[];
        appLogs: AppLogStore;
        /** Test hook: called after each deploy step. */
        afterDeployStep?: (step: DeployStep) => void;
    }) {
        this.actionSlots = actionSlots(deps.services.config.limits.actionWorkers);
    }

    private get services(): PlatformServices {
        return this.deps.services;
    }

    private withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
        const run = (this.locks.get(key) ?? Promise.resolve()).then(fn, fn);
        const tail = run.then(() => undefined, () => undefined);
        this.locks.set(key, tail);
        void tail.then(() => {
            if (this.locks.get(key) === tail) {
                this.locks.delete(key);
            }
        });
        return run;
    }

    private originFor(app: AppRecord): string {
        return this.services.config.appUrlTemplate.originFor(app.slug);
    }

    /** The app's own hostname first, then its aliases, as the manifest and the hostname routes list them. */
    domains(app: AppRecord): InspectDomain[] {
        const entry = (slug: string, primary: boolean): InspectDomain => {
            const url = this.services.config.appUrlTemplate.originFor(slug);
            return { hostname: new URL(url).host, kind: primary ? "app" : "alias", primary, status: "active", url };
        };
        return [entry(app.slug, true), ...this.services.platform.listAppAliases(app.id).map((slug) => entry(slug, false))];
    }

    private limitsRecord(): Record<string, number> {
        const limits = this.services.config.limits;
        return {
            artifactBytes: limits.artifactBytes,
            fileBytes: limits.fileBytes,
            stateBytes: limits.appBytes,
            stateRows: limits.appRows,
            storageBytesPerOwner: limits.storageBytesPerOwner,
            transactionMs: limits.transactionMs
        };
    }

    /** The app's log: each entry goes to its file on disk and to the server log, and the newest are kept in memory for inspection, starting from what is on disk. */
    private appLog(app: AppRecord): LogBuffer {
        const { log } = this.services;
        const { appLogs } = this.deps;
        const buffer = new LogBuffer({
            write: (entry: LogEntry) => {
                appLogs.append(app.id, entry);
                try {
                    log[entry.level]("app log", { app: app.slug, appId: app.id, message: entry.message, data: JSON.parse(JSON.stringify(entry.data ?? null)) as unknown });
                }
                catch {
                    log[entry.level]("app log", { app: app.slug, appId: app.id, message: entry.message });
                }
            }
        });
        buffer.entries = recentAppLogs(appLogs.root, app.id, { limit: buffer.maxEntries });
        return buffer;
    }

    private inspectionAccess(appId: string, req: IncomingMessage): InspectionAccess {
        const principal = authenticateBearer(this.services, req.headers.authorization);
        if (!principal) {
            return { allowed: false, status: 401, error: noPrincipalReason(this.services.platform, req.headers.authorization) };
        }
        const app = this.services.platform.getApp(appId);
        if (!app || !mayManageApp(principal, app)) {
            return { allowed: false, status: 403, error: "This credential may not inspect this app." };
        }
        return { allowed: true };
    }

    private buildFrom(stored: StoredArtifact, app: App<AppDefinition>, env: Record<string, string>): AppBuild {
        return {
            app,
            builtAt: new Date().toISOString(),
            clientBundle: stored.clientBundle,
            clientBundleHash: stored.artifact.client.bundleHash,
            env,
            favicon: (stored.artifact.favicon ?? null) as ResolvedAppFavicon | null,
            serverOut: stored.serverPath,
            tools: stored.artifact.server.tools ?? {}
        };
    }

    /** A runtime for `build` on the app's database, its schema activated. Throws when activation fails. */
    private async startRuntime(app: AppRecord, build: AppBuild, version: string, deleteTables?: TableDeletion[]): Promise<Loaded> {
        const { config, secrets, log } = this.services;
        const stateCell = withinHandler(app.id, "schema activation", () => new StateCell(build.app.schema as Schema | undefined, {
            cursorSecret: secrets.cursorSecret,
            deleteTables,
            appId: app.id,
            store: this.deps.store,
            transactionLimits: { timeoutMs: config.limits.transactionMs, stateRowsLimit: config.limits.appRows, stateBytesLimit: config.limits.appBytes }
        }));
        await stateCell.activation;
        const appId = app.id;
        const runtime = createAppRuntime({
            actionEnv: ACTION_WORKER_ENV,
            actionSlots: this.actionSlots,
            allowGuestOverride: false,
            allowGuestUploads: config.allowGuestUploads,
            admitGuestSession: (req) => this.guestSessions.take(this.clients.get(req) ?? "").allowed,
            authBaseUrl: config.origins.signIn,
            build,
            defaultAuth: createSignedOutAuth(),
            describe: () => {
                const current = this.services.platform.getApp(appId) ?? app;
                return {
                    artifactHash: this.runtimes.get(appId)?.version ?? version,
                    domains: this.domains(current),
                    inspectPolicy: "private",
                    limits: this.limitsRecord(),
                    slug: current.slug,
                    updatedAt: new Date(current.updatedAt).toISOString(),
                    url: this.originFor(current)
                };
            },
            exposeErrorDetail: false,
            inspection: (req) => this.inspectionAccess(appId, req),
            logs: this.appLog(app),
            onRequestError: (error) => log.error("app request failed", { app: app.slug, appId, error }),
            origin: (req) => this.origins.get(req) ?? this.originFor(app),
            ownerId: app.ownerId,
            pageHeaders: PAGE_HEADERS,
            providers: this.deps.providers,
            signInService: () => this.services.signIn,
            stateCell,
            storage: this.deps.files,
            storageLimits: { maxFileBytes: config.limits.fileBytes, maxOwnerBytes: config.limits.storageBytesPerOwner },
            maxSubscriptionsPerConnection: config.limits.subscriptionsPerConnection
        });
        return { runtime, version };
    }

    private async loadVersion(app: AppRecord, version: string, env = this.services.platform.getAppServerEnv(app.id)): Promise<Loaded> {
        const stored = this.deps.artifacts.get(app.id, version);
        const key = `${app.id} ${version}`;
        const module = this.modules.get(key) ?? await withinHandler(app.id, "loading the server bundle", () => importApp(stored.serverPath));
        this.modules.set(key, module);
        return this.startRuntime(app, this.buildFrom(stored, module, env), version);
    }

    /** Removes an app whose first deploy never finished, so the deploy can be sent again under the same slug. */
    private async forgetUnfinishedApp(app: AppRecord): Promise<void> {
        await this.deps.store.deleteAppDatabase(app.id);
        this.deps.appLogs.release(app.id);
        rmSync(join(this.deps.artifacts.root, app.id), { recursive: true, force: true });
        rmSync(join(this.services.paths.logs, app.id), { recursive: true, force: true });
        this.services.platform.deleteApp(app.id);
    }

    /** The app's runtime, loading its active version on first use. Null when it has none or it cannot load. */
    private async runtimeFor(app: AppRecord): Promise<Loaded | null> {
        const ready = this.runtimes.get(app.id);
        if (ready) {
            return ready;
        }
        return this.withLock(app.id, async () => {
            const current = this.services.platform.getApp(app.id);
            if (this.closed || !current || current.status !== "active" || current.activeVersion === null) {
                return null;
            }
            const existing = this.runtimes.get(app.id);
            if (existing) {
                return existing;
            }
            try {
                const loaded = await this.loadVersion(current, current.activeVersion);
                this.runtimes.set(app.id, loaded);
                return loaded;
            }
            catch (error) {
                this.services.log.error("app failed to load", { app: current.slug, appId: current.id, version: current.activeVersion, error });
                return null;
            }
        });
    }

    /** The running app, loaded if need be, for in-process readers. Null when it is not active or cannot load. */
    async runtime(app: AppRecord): Promise<AppRuntime | null> {
        return (await this.runtimeFor(app))?.runtime ?? null;
    }

    /**
     * Start-up: finishes a deploy that was recorded but not marked active, or
     * drops it when its version cannot be activated, then loads every active app.
     */
    async start(): Promise<void> {
        this.deps.artifacts.clearStaging();
        const { platform, log } = this.services;
        for (const app of platform.listApps()) {
            await this.withLock(app.id, async () => {
                if (app.intendedVersion === null) {
                    return;
                }
                if (app.activeVersion === null) {
                    // The client that sent a first deploy never got its answer and sends it again, so finishing it here would leave a second copy of the app.
                    await this.forgetUnfinishedApp(app);
                    log.warn("removed an app whose first deploy a stop interrupted", { app: app.slug, appId: app.id, version: app.intendedVersion });
                    return;
                }
                if (app.status !== "active") {
                    platform.updateApp(app.id, { intendedVersion: null, intendedServerEnv: null });
                    return;
                }
                // The version and the environment it was deployed with become active together, or neither does.
                const env = platform.getAppIntendedServerEnv(app.id) ?? platform.getAppServerEnv(app.id);
                try {
                    const loaded = await this.loadVersion(app, app.intendedVersion, env);
                    this.runtimes.set(app.id, loaded);
                    platform.updateApp(app.id, { activeVersion: app.intendedVersion, intendedVersion: null, intendedServerEnv: null, serverEnv: env });
                    log.warn("finished a deploy that a stop interrupted", { app: app.slug, appId: app.id, version: app.intendedVersion });
                }
                catch (error) {
                    platform.updateApp(app.id, { intendedVersion: null, intendedServerEnv: null });
                    log.warn("dropped a deploy that a stop interrupted", { app: app.slug, appId: app.id, version: app.intendedVersion, error });
                }
            });
        }
        for (const app of platform.listApps()) {
            if (app.status === "active") {
                await this.runtimeFor(app);
            }
        }
    }

    async request(req: IncomingMessage, res: ServerResponse, target: AppTarget): Promise<void> {
        if (target.app.status !== "active") {
            closedResponse(res, target.app);
            return;
        }
        const loaded = await this.runtimeFor(target.app);
        if (!loaded) {
            res.writeHead(503, { "cache-control": "no-store", "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: "This app has no version that can be served. Its owner can deploy it again." }));
            return;
        }
        this.origins.set(req, target.origin);
        this.clients.set(req, target.clientAddress);
        await loaded.runtime.request(req, res);
    }

    upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, target: AppTarget): void {
        if (target.app.status !== "active") {
            rejectUpgrade(socket, target.app.status === "archived" ? 503 : 410, target.app.status === "archived" ? "Service Unavailable" : "Gone");
            return;
        }
        const { connections, connectionsPerAddress } = this.services.config.limits;
        const address = target.clientAddress;
        const fromAddress = this.socketsFrom.get(address) ?? 0;
        if (this.socketsOpen >= connections || fromAddress >= connectionsPerAddress) {
            rejectUpgrade(socket, 429, "Too Many Requests");
            return;
        }
        this.socketsOpen += 1;
        this.socketsFrom.set(address, fromAddress + 1);
        socket.once("close", () => {
            this.socketsOpen -= 1;
            const left = (this.socketsFrom.get(address) ?? 1) - 1;
            if (left > 0) this.socketsFrom.set(address, left);
            else this.socketsFrom.delete(address);
        });
        this.origins.set(req, target.origin);
        const ready = this.runtimes.get(target.app.id);
        if (ready) {
            ready.runtime.upgrade(req, socket, head);
            return;
        }
        void this.runtimeFor(target.app).then((loaded) => {
            if (loaded) {
                loaded.runtime.upgrade(req, socket, head);
            }
            else {
                rejectUpgrade(socket, 503, "Service Unavailable");
            }
        });
    }

    private uniqueSlug(name: string): string {
        const base = slugBase(name);
        for (let n = 1; ; n += 1) {
            const slug = n === 1 ? base : `${base}-${n}`;
            if (!this.services.platform.getAppBySlug(slug)) {
                return slug;
            }
        }
    }

    /** The app `principal` may manage, or an HttpError that says why not. */
    manageableApp(principal: Principal, appId: string): AppRecord {
        const app = this.services.platform.getApp(appId);
        if (!app || app.ownerId !== principal.accountId) {
            throw new HttpError(404, `No app ${appId} belongs to this account. List yours with nook apps list.`);
        }
        if (!mayManageApp(principal, app)) {
            throw new HttpError(403, "This credential is limited to another app.");
        }
        return app;
    }

    /**
     * Creates an app (`appId` null) or updates one, and answers once the new
     * version is serving. Nothing the request carries is written or run before
     * every check that can refuse it passed: who may deploy, the app's status
     * and the payload. An update holds the app's lock from its first check, so
     * an archive or terminate cannot land between the check and the import.
     */
    async deploy(principal: Principal, appId: string | null, body: unknown): Promise<DeployResult> {
        if (appId === null) {
            this.deployableApp(principal, null);
            const { payload, deleteTables } = this.checkedPayload(body);
            if (deleteTables.length > 0) {
                throw new HttpError(400, "deleteTables applies only when updating an existing app.");
            }
            const { staged, module } = await this.load(null, payload);
            return this.withLock("create", async () => {
                // Recorded with its intended version, so a stop before the deploy finishes leaves nothing start-up cannot clean up.
                const app = this.services.platform.createApp({ ownerId: principal.accountId, slug: this.uniqueSlug(payload.artifact.name ?? "app"), name: payload.artifact.name ?? "Nook App", intendedVersion: payload.artifactHash });
                return this.withLock(app.id, async () => {
                    try {
                        return await this.activate(app, staged, module, payload.serverEnv, []);
                    }
                    catch (error) {
                        await this.forgetUnfinishedApp(app);
                        throw error;
                    }
                });
            });
        }
        return this.withLock(appId, async () => {
            const app = this.deployableApp(principal, appId)!;
            const { payload, deleteTables } = this.checkedPayload(body);
            const { staged, module } = await this.load(appId, payload);
            return this.activate(app, staged, module, payload.serverEnv, deleteTables);
        });
    }

    /** The app `principal` may deploy a new version of, or null for a new app; otherwise an HttpError that says why not. */
    deployableApp(principal: Principal, appId: string | null): AppRecord | null {
        if (appId === null) {
            if (principal.appId !== null) {
                throw new HttpError(403, "This credential is limited to one app and cannot create another.");
            }
            return null;
        }
        const app = this.manageableApp(principal, appId);
        if (app.status !== "active") {
            throw new HttpError(409, app.status === "archived"
                ? `App ${appId} is archived. Restore it with nook apps restore ${appId}, then deploy again.`
                : `App ${appId} was terminated and cannot be updated.`);
        }
        return app;
    }

    private checkedPayload(body: unknown): { payload: ReturnType<typeof validateDeployPayload>; deleteTables: TableDeletion[] } {
        if (!isPlainObject(body)) {
            throw new HttpError(400, "The deploy body must be a JSON object with artifact and clientBundle.");
        }
        try {
            return {
                payload: validateDeployPayload(body, { maxArtifactBytes: this.services.config.limits.artifactBytes }),
                deleteTables: parseTableDeletions(body.deleteTables)
            };
        }
        catch (error) {
            throw new HttpError(400, errorMessage(error), error instanceof DiagnosticsError ? { diagnostics: error.diagnostics } : {});
        }
    }

    /** Stages the version and imports its server bundle: the first time a deploy's code runs. The schema check needs the module, so it comes after. */
    private async load(appId: string | null, payload: ReturnType<typeof validateDeployPayload>): Promise<{ staged: StagedArtifact; module: App<AppDefinition> }> {
        const staged = this.deps.artifacts.stage({ artifact: payload.artifact, artifactHash: payload.artifactHash, clientBundle: payload.clientBundle });
        try {
            const module = appId === null
                ? await importApp(staged.serverPath)
                : this.modules.get(`${appId} ${staged.version}`) ?? await withinHandler(appId, "loading the server bundle", () => importApp(staged.serverPath));
            serializeSchema(module.schema as Schema | undefined);
            return { staged, module };
        }
        catch (error) {
            this.deps.artifacts.discard(staged);
            throw new HttpError(400, `The server bundle could not be loaded: ${errorMessage(error)}`);
        }
    }

    private async activate(app: AppRecord, staged: StagedArtifact, module: App<AppDefinition>, serverEnv: Record<string, string> | undefined, deleteTables: TableDeletion[]): Promise<DeployResult> {
        const { platform, log } = this.services;
        const step = (name: DeployStep) => this.deps.afterDeployStep?.(name);
        const stored = this.deps.artifacts.place(app.id, staged);
        step("stored");
        const previousEnv = platform.getAppServerEnv(app.id);
        // The new environment waits beside the intended version; the stored one stays the running version's until the new one is marked.
        platform.updateApp(app.id, { intendedVersion: stored.version, intendedServerEnv: serverEnv ?? null });
        step("intended");
        const build = this.buildFrom(stored, module, serverEnv ?? previousEnv);
        const running = this.runtimes.get(app.id);
        let loaded: Loaded;
        try {
            if (running) {
                await withinHandler(app.id, "schema activation", () => running.runtime.replaceBuild(build, deleteTables));
                running.version = stored.version;
                loaded = running;
            }
            else {
                loaded = await this.startRuntime(app, build, stored.version, deleteTables);
                this.runtimes.set(app.id, loaded);
            }
        }
        catch (error) {
            platform.updateApp(app.id, { intendedVersion: null, intendedServerEnv: null });
            if (error instanceof DestructiveSchemaChangeError) {
                throw new HttpError(409, error.message, { code: error.code, tables: error.tables });
            }
            log.error("deploy activation failed", { app: app.slug, appId: app.id, version: stored.version, error });
            throw new HttpError(400, `The new version could not be activated: ${errorMessage(error)}`);
        }
        step("activated");
        const marked = platform.updateApp(app.id, { activeVersion: stored.version, intendedVersion: null, intendedServerEnv: null, name: stored.artifact.name ?? app.name, ...(serverEnv === undefined ? {} : { serverEnv }) }) ?? app;
        step("marked");
        this.modules.set(`${app.id} ${stored.version}`, module);
        loaded.runtime.broadcastRefresh();
        log.info("deployed", { app: marked.slug, appId: marked.id, version: stored.version });
        return { app: marked, version: stored.version };
    }

    async setStatus(principal: Principal, appId: string, action: "archive" | "restore" | "terminate"): Promise<AppRecord> {
        return this.withLock(appId, async () => {
            const app = this.manageableApp(principal, appId);
            const { platform } = this.services;
            if (action === "restore") {
                if (app.status === "terminated") {
                    throw new HttpError(409, `App ${appId} was terminated and cannot be restored.`);
                }
                return platform.updateApp(appId, { status: "active" }) ?? app;
            }
            if (app.status === "terminated" && action === "archive") {
                throw new HttpError(409, `App ${appId} was terminated and cannot be archived.`);
            }
            const updated = platform.updateApp(appId, { status: action === "archive" ? "archived" : "terminated" }) ?? app;
            if (action === "terminate") {
                platform.revokeAppCredentials(appId, Date.now());
            }
            const running = this.runtimes.get(appId);
            this.runtimes.delete(appId);
            await running?.runtime.close();
            // A closed app holds no open file, so `nook admin purge` frees its space at once.
            await this.deps.store.release(appId);
            this.deps.appLogs.release(appId);
            return updated;
        });
    }

    async close(): Promise<void> {
        this.closed = true;
        const running = [...this.runtimes.values()];
        this.runtimes.clear();
        await Promise.allSettled(running.map(({ runtime }) => runtime.close()));
    }
}
