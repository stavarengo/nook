// What a unit plugs into `nook serve`: a PlatformModule listed in modules.ts.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { SignInService } from "../auth.js";
import type { Row } from "../database/query.js";
import type { ResourceUsage } from "../database/store.js";
import type { LogEntry } from "../runtime.js";
import type { AppStorageListing } from "../storage.js";
import type { OriginName, PlatformConfig } from "./config.js";
import type { DataPaths } from "./data-dir.js";
import type { SqliteAppStore } from "../database/sqlite-store.js";
import type { StorageProvider } from "../storage.js";
import type { ArtifactStore } from "./apps/artifacts.js";
import type { AppLogStore } from "./apps/logs.js";
import type { Logger } from "./log.js";
import type { PlatformSecrets } from "./secrets.js";
import type { Account, AppRecord, IdentityStore, PlatformStore } from "./stores.js";

export type AppRowsPage =
    | { status: "ok"; rows: Row[]; /** Pass it back for the next page; null on the last one. */ next: string | null }
    /** `stale-cursor`: the cursor is for another table, another schema, or was not made here. */
    | { status: "not-running" | "no-table" | "stale-cursor" };

export type AppUsage = {
    state: ResourceUsage;
    /** Counted since the app last started; null when it is not running. */
    today: { requests: number; mutations: number } | null;
};

/**
 * Reads deployed apps in process, for a caller that has already checked who is asking: it takes no credential and checks none.
 * Nothing here changes an app or its data. An app that is not running (archived, terminated, or unable to load) has no tables to list.
 */
export interface AppReader {
    /** Whether the app's code is loaded and answering. */
    running(app: AppRecord): Promise<boolean>;
    /** The newest log lines, oldest first. */
    logs(app: AppRecord): Promise<LogEntry[]>;
    tables(app: AppRecord): Promise<{ name: string; rows: number }[] | null>;
    /** One page of a table. A cursor works only in the order that made it. */
    rows(app: AppRecord, table: string, cursor: string | null, order: "newest" | "oldest"): Promise<AppRowsPage>;
    files(app: AppRecord): Promise<AppStorageListing>;
    usage(app: AppRecord): Promise<AppUsage>;
}

/** Archives, restores or terminates an app of `owner`, ending its open sockets unless it restores. Throws an HttpError when the app is not theirs or cannot change. */
export type SetAppStatus = (owner: Account, appId: string, action: "archive" | "restore" | "terminate") => Promise<AppRecord>;

/** Where deployed apps keep what they own: their databases, stored files, artifacts and logs. */
export type AppStorage = {
    databases: SqliteAppStore;
    files: StorageProvider;
    artifacts: ArtifactStore;
    logs: AppLogStore;
};

export type PlatformServices = {
    config: PlatformConfig;
    paths: DataPaths;
    platform: PlatformStore;
    identity: IdentityStore;
    /** Opened by `startPlatformServer`, which closes it after every module. */
    apps: AppStorage;
    secrets: PlatformSecrets;
    log: Logger;
    /** Answers whether an identity token's session is still valid, without HTTP. Provided by one module; reading it during `setup` or when no module provides it throws, so read it when a request arrives. */
    readonly signIn: SignInService;
    /** Provided by one module, under the same rule as `signIn`. */
    readonly appReader: AppReader;
    /** Provided by one module, under the same rule as `signIn`. */
    readonly setAppStatus: SetAppStatus;
};

export type HttpMethod = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS";

export type RouteContext = {
    /** The request with its body already read. Its URL carries the configured origin, never the Host header. */
    request: Request;
    url: URL;
    /** Values of the `{name}` segments of the route path, decoded, and `*` for the rest of a wildcard path. */
    params: Record<string, string>;
    /** The configured origin of the route, for cookies, audiences and same-origin checks. */
    origin: string;
    /** Where the request comes from, for rate limits and logs and nothing else. See `clientAddress` in http.ts. */
    clientAddress: string;
    requestId: string;
};

export type Route = {
    method: HttpMethod;
    /** Exact path. A `{name}` segment matches one segment; a final `*` matches the rest. Static segments win over `{name}`, and `{name}` over `*`. */
    path: string;
    handler(context: RouteContext): Response | Promise<Response>;
    /** Largest request body accepted; larger ones get 413 before the handler runs. Defaults to `limits.requestBodyBytes`. */
    maxBodyBytes?: number;
    /**
     * Runs before the body is read, on a request without one; throw an HttpError to refuse. A route whose `maxBodyBytes` is above
     * `limits.requestBodyBytes` must have it, so a caller the route would refuse cannot make the server hold a large body.
     */
    admit?(context: RouteContext): void | Promise<void>;
    /** CORS headers for a request sent from `origin`, null when it sent none. The front puts them on every answer of the route, the errors it answers itself included, so a page on that origin can read the status. */
    cors?(origin: string | null): Record<string, string>;
};

/** A request for a registered app, resolved from the Host header through the app URL template and the app registry. */
export type AppTarget = {
    app: AppRecord;
    /** The canonical https origin of the slug the host named, the app's own or an alias. Use it instead of anything in the request. */
    origin: string;
    /** Where the request comes from, for rate limits and logs and nothing else. */
    clientAddress: string;
};

/** Serves app hosts. The front hands over every request and WebSocket upgrade whose host is a registered app, whatever the app's status. */
export interface AppHost {
    request(req: IncomingMessage, res: ServerResponse, target: AppTarget): Promise<void>;
    upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, target: AppTarget): void;
    /** Called on stop after the listener stops accepting, before the databases close. Ends sockets the HTTP server does not track. */
    close(): Promise<void>;
}

export type ModuleParts = {
    routes?: Partial<Record<OriginName, Route[]>>;
    /** The page a browser gets for an address no route of the origin serves. Without one, the answer is a JSON 404. At most one per host. */
    notFound?: Partial<Record<OriginName, () => Response>>;
    /** At most one module provides it. */
    appHost?: AppHost;
    /** At most one module provides it. Other modules reach it as `services.signIn`. */
    signIn?: SignInService;
    /** At most one module provides it. Other modules reach it as `services.appReader`. */
    appReader?: AppReader;
    /** At most one module provides it. Other modules reach it as `services.setAppStatus`. */
    setAppStatus?: SetAppStatus;
    close?(): void | Promise<void>;
};

export type PlatformModule = {
    name: string;
    setup(services: PlatformServices): ModuleParts | Promise<ModuleParts>;
};
