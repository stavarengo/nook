import type { AppSchema, ToolIr } from "./ir.js";
import type { JsonRecord } from "./json.js";
/** Read-only GET routes of every app runtime, under `nook dev` and on a server. */
export const INSPECT_SYSTEM_PATHS = [
    "/__nook/db",
    "/__nook/db/export",
    "/__nook/db/tables",
    "/__nook/logs",
    "/__nook/manifest",
    "/__nook/storage",
    "/__nook/usage",
    "/__nook/url"
] as const;
export type InspectSystemPath = (typeof INSPECT_SYSTEM_PATHS)[number];
export function isInspectSystemPath(pathname: string): pathname is InspectSystemPath {
    return (INSPECT_SYSTEM_PATHS as readonly string[]).includes(pathname);
}
/** Inspection is private on deployed apps and public on the dev server's listening address. */
export type InspectPolicy = "private" | "public";
export type InspectManifestEndpoint = {
    method: string;
    name: string;
    path: string;
    readOnly: boolean;
};
export type InspectManifestMutationDetail = {
    guards: never[];
    mode: string;
    name: string;
};
export type InspectManifestFavicon = {
    bytes: number;
    contentType: string;
    hash: string;
    routePath: string;
    sourcePath: string;
};
/** Database summary inside the manifest. Extra keys come from the store's index and metric inspection. */
export type InspectDatabaseSummary = {
    apiVersion: number | null;
    fullScanWarning: boolean;
    indexCodecVersion: number | null;
    schemaHash: string | null;
} & JsonRecord;
/** An app hostname as the manifest lists it: the app's own name, or an alias `nook domains add` gave it. */
export type InspectDomain = {
    hostname: string;
    kind: string;
    primary: boolean;
    status: string;
    url?: string | null;
} & JsonRecord;
/** GET /__nook/manifest for an authorized caller. */
export type InspectManifest = {
    actions: string[];
    artifactHash: string | null;
    clientBundleHash: string | null;
    database: InspectDatabaseSummary;
    appId: string;
    domains: InspectDomain[];
    endpoints: InspectManifestEndpoint[];
    executionError?: string;
    favicon: InspectManifestFavicon | null;
    inspectPolicy: InspectPolicy;
    limits: Record<string, number> | null;
    mutationDetails: InspectManifestMutationDetail[];
    mutations: string[];
    name: string;
    queries: string[];
    runtimeVersion: string;
    schema: AppSchema;
    slug: string | null;
    /** WebMCP tools the app page registers, keyed by handler name. */
    tools: Record<string, ToolIr>;
    updatedAt: string | null;
    url: string | null;
};
/** One daily counter. `windowStart` is the UTC midnight the count belongs to. */
export type UsageBucket = {
    bucket: string;
    count: number;
    windowStart: string;
};
export type InspectStateUsage = {
    stateBytes: number;
    stateRows: number;
};
/** GET /__nook/usage. `usage` holds the `requests` and `mutations` daily counters, counted since the app started and never capped. */
export type InspectUsage = {
    /** The limits the server enforces, such as `stateRows` and `stateBytes`. Null when it enforces none. */
    limits: Record<string, number> | null;
    state: InspectStateUsage;
    usage: UsageBucket[];
};
/** One log line as GET /__nook/logs returns it, newest last. */
export type InspectLogEntry = {
    at: string;
    data: unknown;
    level: string;
    message: string;
};
/** GET /__nook/db/tables for an authorized caller. `database` is the store's index and metric report. */
export type InspectDbTables = {
    counts: Record<string, number>;
    database: unknown;
    tables: string[];
};
/** GET /__nook/db for an authorized caller. Row output stops at the app's `rowsReturned` limit. */
export type InspectDbDump = {
    database: unknown;
    tables: Record<string, JsonRecord[]>;
    truncated: boolean;
};
/** GET /__nook/url. */
export type InspectUrl = {
    basePath: string;
    url: string | null;
};
/** UTC midnight of the current day, the window every daily counter is keyed by. */
export function dayWindowStart(now: Date = new Date()): string {
    return `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
}
/**
 * In-memory daily counters for one app: the `requests` and `mutations` buckets
 * that `nook inspect --usage` reports. Counting only. Callers decide whether to
 * enforce a limit.
 */
export class DailyUsageCounter {
    #counts = new Map<string, number>();
    increment(bucket: string): UsageBucket {
        const windowStart = dayWindowStart();
        const key = `${bucket}\n${windowStart}`;
        const count = (this.#counts.get(key) ?? 0) + 1;
        this.#counts.set(key, count);
        return { bucket, count, windowStart };
    }
    snapshot(): UsageBucket[] {
        return Array.from(this.#counts, ([key, count]) => {
            const [bucket, windowStart] = key.split("\n");
            return { bucket, count, windowStart };
        });
    }
}
