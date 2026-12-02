// Inspection responses of the app runtime. The shapes come from core, so
// `nook dev` and a server answer the same `/__nook/*` paths alike.
import { DailyUsageCounter, type InspectManifest, type InspectUrl, type InspectUsage, type ToolIr } from "../../_core/index.js";
import type { InspectDomain, InspectPolicy } from "../../_core/inspection.js";
import { rec } from "../../artifact/json.js";
import { DEFAULT_APP_LIMITS, sha256 } from "../../artifact/shared.js";
import { serializeSchema } from "../../artifact/source-scan.js";
import { NOOK_VERSION } from "../../version.js";
import { endpointDefinitions } from "./http-adapters.js";
import type { ResolvedAppFavicon } from "../../favicon.js";
import type { StateCell } from "../../runtime.js";
import type { AppSchema } from "../../_core/index.js";
export { DailyUsageCounter };
// A dev server reports the default app limits.
export const DEV_APP_LIMITS: Record<string, number> = { ...DEFAULT_APP_LIMITS };
/** What the inspection routes say about the app a runtime serves. `nook dev` fills in only `url`. */
export type AppDescription = {
    url: string;
    artifactHash?: string | null;
    domains?: InspectDomain[];
    inspectPolicy?: InspectPolicy;
    limits?: Record<string, number>;
    slug?: string | null;
    updatedAt?: string;
};
export type DevInspectBuild = {
    app: {
        actions?: Record<string, unknown>;
        endpoints?: Record<string, unknown>;
        mutations?: Record<string, unknown>;
        name?: string;
        queries?: Record<string, unknown>;
        schema?: unknown;
    };
    builtAt: string;
    clientBundleHash: string;
    favicon: ResolvedAppFavicon | null;
    tools: Record<string, ToolIr>;
};
export function clientBundleHash(clientBundle: Buffer): string {
    return sha256(clientBundle);
}
// Pure shaping. The caller reads `build`, `database`, and `databaseManifest`
// in one serialized `StateCell` step so they describe the same build.
export function devManifest({ build, database, databaseManifest, description, appId }: {
    build: DevInspectBuild;
    database: unknown;
    databaseManifest: Pick<ReturnType<StateCell["manifest"]>, "apiVersion" | "indexCodecVersion" | "schemaHash">;
    description: AppDescription;
    appId: string;
}): InspectManifest {
    const { app } = build;
    const { apiVersion, indexCodecVersion, schemaHash } = databaseManifest;
    return {
        actions: Object.keys(app.actions ?? {}),
        artifactHash: description.artifactHash ?? null,
        clientBundleHash: build.clientBundleHash,
        database: {
            apiVersion,
            fullScanWarning: false,
            indexCodecVersion,
            schemaHash,
            ...rec(database)
        },
        appId,
        domains: description.domains ?? [],
        endpoints: endpointDefinitions(app).map(({ method, name, path, readOnly }) => ({
            method,
            name,
            path,
            readOnly
        })),
        favicon: build.favicon
            ? {
                bytes: build.favicon.bytes,
                contentType: build.favicon.contentType,
                hash: build.favicon.hash,
                routePath: build.favicon.routePath,
                sourcePath: build.favicon.sourcePath
            }
            : null,
        inspectPolicy: description.inspectPolicy ?? "public",
        limits: description.limits ?? DEV_APP_LIMITS,
        mutationDetails: Object.keys(app.mutations ?? {}).map((name) => ({
            guards: [],
            mode: "source-backed",
            name
        })),
        mutations: Object.keys(app.mutations ?? {}),
        name: app.name ?? "Nook App",
        queries: Object.keys(app.queries ?? {}),
        runtimeVersion: NOOK_VERSION,
        // The same serializer the artifact uses, so `schema` matches a server's byte for byte.
        schema: serializeSchema(rec(app.schema)).schema as AppSchema,
        slug: description.slug ?? null,
        tools: build.tools,
        updatedAt: description.updatedAt ?? build.builtAt,
        url: description.url
    };
}
/** `nook dev` caps no stored rows or bytes, so it reports no limits unless the server describing the app gives them. */
export async function devUsage({ counter, limits = null, stateCell }: {
    counter: DailyUsageCounter;
    limits?: Record<string, number> | null;
    stateCell: StateCell;
}): Promise<InspectUsage> {
    return {
        limits,
        state: await stateCell.store.resourceUsage(stateCell.appId),
        usage: counter.snapshot()
    };
}
export function devUrl(url: string): InspectUrl {
    return { basePath: "", url };
}
