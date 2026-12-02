import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { resolve } from "node:path";
import { cliCommand } from "../command.js";
import { hasFlag, positionals, readArg, readNumberArg, root, usageError } from "./args.js";
import { DATABASE_EXPORT_RESPONSE_BYTES_MAX, writeDatabaseExport } from "./db-export.js";
import { configuredControlApiUrl, controlApiUrl, isLocalHostname, normalizeAppUrl, readAppBinding, readResponseJson } from "./control-api.js";
import { authorizationHeaders } from "./credentials.js";
import { readBoundedResponseText, type TextResponse } from "../response-body.js";
import { refusedCredentialAction, requestFailedMessage, signInCommand } from "./errors.js";
import type { InspectDomain, InspectManifest, InspectManifestEndpoint, InspectUsage } from "../_core/inspection.js";
import type { ToolIr } from "../_core/ir.js";
import type { DatabaseMetrics } from "../database/store.js";
/** An app id or URL after the lookup, before a credential is chosen. */
type ResolvedServerTarget = {
    api: string;
    appId: string | null;
    url: string;
};
type ManifestIndexReport = {
    error?: string;
    name: string;
    rowCount?: number;
    state: string;
    table: string;
};
/**
 * The manifest as this command reads it. A server of another Nook version may
 * omit fields, so every field is optional and arrays are checked before use.
 */
type InspectManifestView = Partial<Pick<InspectManifest, "artifactHash" | "appId" | "favicon" | "mutations" | "queries" | "runtimeVersion" | "updatedAt" | "url">> & {
    database?: {
        apiVersion?: number | null;
        failedIndexes?: ManifestIndexReport[];
        indexes?: ManifestIndexReport[];
        metrics?: Partial<DatabaseMetrics>[];
        schemaHash?: string | null;
    };
    domains?: InspectDomain[];
    endpoints?: InspectManifestEndpoint[];
    mutationDetails?: {
        guards?: {
            equalsAuth: string;
            field: string;
            operation: string;
            table: string;
        }[];
        mode: string;
        name: string;
    }[];
    tools?: Record<string, ToolIr>;
};
// The same hostnames `--api` accepts over plain HTTP, so a control API on `*.localhost`
// gets the Host header fallback too.
function isLocalApiUrl(value: string): boolean {
    try {
        return isLocalHostname(new URL(value).hostname);
    }
    catch {
        return false;
    }
}
export async function requestWithHostHeader(url: string, headers: Record<string, string>, signal?: AbortSignal, maxResponseBytes?: number): Promise<TextResponse> {
    const requestUrl = new URL(url);
    const transport = requestUrl.protocol === "https:" ? httpsRequest : httpRequest;
    return new Promise((resolveRequest, rejectRequest) => {
        let settled = false;
        const resolveOnce = (response: TextResponse) => {
            if (!settled) {
                settled = true;
                resolveRequest(response);
            }
        };
        const rejectOnce = (error: unknown) => {
            if (!settled) {
                settled = true;
                rejectRequest(error);
            }
        };
        const req = transport({
            headers,
            hostname: requestUrl.hostname,
            method: "GET",
            path: `${requestUrl.pathname}${requestUrl.search}`,
            port: requestUrl.port,
            signal
        }, (res) => {
            const chunks: Buffer[] = [];
            let bytes = 0;
            res.on("data", (chunk: Buffer) => {
                bytes += chunk.byteLength;
                if (maxResponseBytes !== undefined && bytes > maxResponseBytes) {
                    res.destroy();
                    rejectOnce(new Error(`The database export response passed the ${maxResponseBytes} byte limit. Use an app query with paginate() to read smaller pages.`));
                    return;
                }
                chunks.push(chunk);
            });
            res.on("end", () => {
                if (settled) {
                    return;
                }
                const body = Buffer.concat(chunks).toString("utf8");
                resolveOnce({
                    ok: (res.statusCode ?? 500) >= 200 && (res.statusCode ?? 500) < 300,
                    status: res.statusCode ?? 500,
                    text: async () => body
                });
            });
            res.once("aborted", () => rejectOnce(new Error("The database export connection dropped before the response finished. Run the command again.")));
            res.once("error", (error) => rejectOnce(error));
        });
        req.on("error", rejectOnce);
        req.end();
    });
}
async function resolveServerTarget(target: string, args: string[], signal?: AbortSignal): Promise<ResolvedServerTarget> {
    if (!target) {
        throw new Error(`Expected an app id or app URL as the first argument, for example ${cliCommand} inspect app_123. List your apps with ${cliCommand} apps list.`);
    }
    try {
        // An app URL works without a configured control API.
        const url = new URL(target);
        return { api: configuredControlApiUrl(args), appId: null, url: url.href.replace(/\/+$/g, "") };
    }
    catch {
        const api = controlApiUrl(args);
        const response = await fetch(`${api}/v1/apps/${encodeURIComponent(target)}`, {
            headers: await authorizationHeaders(api),
            signal
        });
        const app = await readResponseJson(response, undefined, {
            api,
            what: `Looking up app ${target}`
        }) as {
            appId?: unknown;
            url?: unknown;
        } | null;
        if (!app ||
            typeof app !== "object" ||
            Array.isArray(app) ||
            typeof app.appId !== "string" ||
            typeof app.url !== "string") {
            throw new Error(`The server's record of app ${target} has no appId or url, so there is nothing to inspect. Redeploy with ${cliCommand} deploy, or pass the app URL directly.`);
        }
        return {
            api,
            appId: app.appId,
            url: app.url.replace(/\/+$/g, "")
        };
    }
}
export const SERVER_TARGET_INFERENCE_TIMEOUT_MS = 1000;
/**
 * The app URL behind an app id or URL, for app routes that take no owner
 * credentials (public downloads, uploads).
 */
export async function deployedAppUrl(target: string, args: string[]): Promise<string> {
    return (await resolveServerTarget(target, args)).url;
}
async function resolveBoundServerTarget(target: string, args: string[], callerSignal: AbortSignal | undefined): Promise<ResolvedServerTarget | null> {
    const controller = new AbortController();
    const onCallerAbort = () => controller.abort(callerSignal?.reason);
    if (callerSignal?.aborted) {
        onCallerAbort();
    }
    else {
        callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
    }
    const timeout = setTimeout(() => controller.abort(new Error("Looking up the app behind this directory timed out.")), SERVER_TARGET_INFERENCE_TIMEOUT_MS);
    timeout.unref();
    try {
        return await resolveServerTarget(target, args, controller.signal);
    }
    catch (error) {
        if (callerSignal?.aborted) {
            throw callerSignal.reason instanceof Error ? callerSignal.reason : error;
        }
        return null;
    }
    finally {
        clearTimeout(timeout);
        callerSignal?.removeEventListener("abort", onCallerAbort);
    }
}
/**
 * The app behind an inspection target on a server, with the credentials the
 * inspect routes expect. `appId` is null when the caller named a URL that is not
 * the app this directory is bound to, because a URL alone does not identify an app.
 */
export type ServerTargetContext = {
    api: string;
    appId: string | null;
    headers: Record<string, string>;
    url: string;
};
/**
 * Resolve a `app-id-or-url` target the way `nook inspect`, `db`, and `logs` do:
 * look the app up through the API and authorize inspection with the signed-in
 * owner credential. A bare URL gets credentials only when `nook.json` resolves
 * to that same URL through the configured API.
 */
export async function serverTargetContext(target: string, args: string[], signal?: AbortSignal, appRoot: string = root): Promise<ServerTargetContext> {
    let resolvedTarget = await resolveServerTarget(target, args, signal);
    if (resolvedTarget.appId === null && resolvedTarget.api) {
        let binding = null;
        try {
            binding = await readAppBinding(appRoot);
        }
        catch {
            binding = null;
        }
        if (binding?.appId) {
            const inferredTarget = await resolveBoundServerTarget(binding.appId, args, signal);
            if (inferredTarget?.appId === binding.appId &&
                normalizeAppUrl(inferredTarget.url) === normalizeAppUrl(resolvedTarget.url)) {
                resolvedTarget = inferredTarget;
            }
        }
    }
    const { api, appId, url } = resolvedTarget;
    const headers = appId !== null ? await authorizationHeaders(api) : {};
    return { api, appId, headers, url };
}
/** Why a request to the app went without the CLI's credential, and how to send one. `what` names what needs it. */
export function unsentCredentialAction(appId: string | null, api: string, what: string): string {
    return appId === null
        ? "The CLI sends its credential only with an app id, or with the URL of the app named in this directory's nook.json. Pass the app id instead of the URL."
        : `${what} needs an owner's credential. Run ${signInCommand(api)}, or set NOOK_TOKEN.`;
}
/** An inspect route on a server refused or failed the request. `body` is the raw response text. */
export class ServerRequestError extends Error {
    readonly status: number;
    readonly body: string;
    readonly sentCredential: boolean;
    constructor(message: string, status: number, body: string, sentCredential: boolean) {
        super(message);
        this.status = status;
        this.body = body;
        this.sentCredential = sentCredential;
        this.name = "ServerRequestError";
    }
}
/**
 * A JSON fetcher for an already resolved target on a server. When the app hostname
 * does not resolve and the API is local, the request is retried against the API
 * with a Host header, which is how a server on this machine serves app routes.
 */
export function serverJsonClientFor({ api, appId, headers, url }: ServerTargetContext, signal?: AbortSignal, maxResponseBytes?: number): (path: string) => Promise<unknown> {
    return async (path) => {
        let response;
        try {
            response = await fetch(`${url}${path}`, { headers, signal });
        }
        catch (error) {
            if (!api || !isLocalApiUrl(api)) {
                throw error;
            }
            response = await requestWithHostHeader(`${api}${path}`, {
                ...headers,
                Host: new URL(url).host
            }, signal, maxResponseBytes);
        }
        const what = `Reading ${path} from ${url}`;
        if (response.status === 401 || response.status === 403) {
            const body = maxResponseBytes === undefined
                ? await response.text()
                : await readBoundedResponseText(response, maxResponseBytes);
            const sentCredential = Boolean(headers.Authorization);
            const next = sentCredential ? refusedCredentialAction(response.status, api) : unsentCredentialAction(appId, api, "Inspection");
            throw new ServerRequestError(requestFailedMessage({ api, body, next, status: response.status, what }), response.status, body, sentCredential);
        }
        return readResponseJson(response, maxResponseBytes, { api, what });
    };
}
export async function serverJsonClient(target: string, args: string[], signal?: AbortSignal, maxResponseBytes?: number, appRoot: string = root): Promise<(path: string) => Promise<unknown>> {
    return serverJsonClientFor(await serverTargetContext(target, args, signal, appRoot), signal, maxResponseBytes);
}
async function serverJson(target: string, path: string, args: string[]): Promise<unknown> {
    return (await serverJsonClient(target, args))(path);
}
// With no target, read the local dev server. Its inspection routes are open on
// loopback, so no token is needed. A URL or app id goes through the server
// client, which adds the CLI's credential when the app directory has a binding.
export async function inspectCommand(args: string[]): Promise<void> {
    // Refused by name: read as a positional, the query name after it would become the app id.
    if (hasFlag(args, "--query") || args.some((arg) => arg.startsWith("--query="))) {
        throw new Error(`${cliCommand} inspect has no --query option: no server reports how a query runs. ${cliCommand} inspect lists the app's queries.`);
    }
    const [target] = positionals(args);
    if (hasFlag(args, "--usage")) {
        const usage: InspectUsage = target
            ? await serverJson(target, "/__nook/usage", args) as InspectUsage
            : JSON.parse(await fetchNookJson(readNumberArg(args, "--port", 3000), "/__nook/usage"));
        if (hasFlag(args, "--json")) {
            console.log(JSON.stringify(usage, null, 2));
            return;
        }
        // Only the limits the server reports are enforced, and none of them is per day.
        const limit = (name: string) => typeof usage.limits?.[name] === "number" ? ` of ${usage.limits[name]}` : "";
        const today = new Date().toISOString().slice(0, 10);
        const dailyCount = (bucket: string) => usage.usage
            .filter((entry) => entry.bucket === bucket && entry.windowStart.slice(0, 10) === today)
            .reduce((total, entry) => total + entry.count, 0);
        console.log(`Stored rows:  ${usage.state.stateRows}${limit("stateRows")}`);
        console.log(`Stored bytes: ${usage.state.stateBytes}${limit("stateBytes")}`);
        console.log(`Requests:     ${dailyCount("requests")} on ${today} (UTC), since the app last started`);
        console.log(`Mutations:    ${dailyCount("mutations")} on ${today} (UTC), since the app last started`);
        return;
    }
    const path = "/__nook/manifest";
    const manifest = (target
        ? await serverJson(target, path, args)
        : JSON.parse(await fetchNookJson(readNumberArg(args, "--port", 3000), path))) as InspectManifestView;
    if (hasFlag(args, "--json")) {
        console.log(JSON.stringify(manifest, null, 2));
        return;
    }
    console.log(`App id:   ${manifest.appId}`);
    if (manifest.url) {
        console.log(`URL:      ${manifest.url}`);
    }
    console.log(`Updated:  ${manifest.updatedAt || "unknown"}`);
    console.log(`Runtime:  ${manifest.runtimeVersion ?? "unknown"}`);
    if (Array.isArray(manifest.domains) && manifest.domains.length > 0) {
        console.log(`Domains:  ${manifest.domains.map((domain) => domain.hostname).join(", ")}`);
    }
    if (manifest.artifactHash) {
        console.log(`Artifact: ${manifest.artifactHash}`);
    }
    if (manifest.favicon) {
        console.log(`Favicon:  ${manifest.favicon.routePath ?? "enabled"}${manifest.favicon.hash ? ` / ${manifest.favicon.hash}` : ""}`);
    }
    if (manifest.database) {
        console.log(`Database: API v${manifest.database.apiVersion ?? "?"}${manifest.database.schemaHash ? ` / ${manifest.database.schemaHash}` : ""}`);
        for (const index of manifest.database.indexes ?? []) {
            console.log(`  index ${index.table}.${index.name}: ${index.state} (${index.rowCount} rows)`);
        }
        for (const index of manifest.database.failedIndexes ?? []) {
            console.log(`  index ${index.table}.${index.name}: ${index.state}${index.error ? ` (${index.error})` : ""}`);
        }
        for (const metric of (manifest.database.metrics ?? []).slice(0, 5)) {
            console.log(`  read ${metric.index ?? "direct"}: returned=${metric.rowsReturned ?? 0} read=${metric.rowsRead ?? 0} bytes=${metric.bytesRead ?? 0}${metric.fullScan ? " full-scan" : ""}`);
        }
    }
    if (Array.isArray(manifest.queries)) {
        console.log(`Queries:  ${manifest.queries.join(", ") || "(none)"}`);
    }
    if (Array.isArray(manifest.mutations)) {
        console.log(`Mutations: ${manifest.mutations.join(", ") || "(none)"}`);
    }
    if (Array.isArray(manifest.endpoints)) {
        const endpoints = manifest.endpoints.map((endpoint) => `${endpoint.method} ${endpoint.path} -> ${endpoint.name}`);
        console.log(`Endpoints: ${endpoints.join(", ") || "(none)"}`);
    }
    if (manifest.tools && Object.keys(manifest.tools).length > 0) {
        console.log("WebMCP tools:");
        for (const [name, tool] of Object.entries(manifest.tools)) {
            const args = Object.entries(tool.args ?? {})
                .map(([arg, field]) => `${arg}${field.optional ? "?" : ""}: ${field.kind === "id" ? `id(${field.table ?? ""})` : field.kind}`)
                .join(", ");
            console.log(`  ${name} (${tool.kind}${args ? `; ${args}` : ""}): ${tool.description}`);
        }
    }
    if (Array.isArray(manifest.mutationDetails) && manifest.mutationDetails.length > 0) {
        console.log("Mutation runtime:");
        for (const detail of manifest.mutationDetails) {
            const guardSummary = (detail.guards ?? [])
                .map((guard) => `${guard.table}.${guard.operation}:${guard.field}=auth.${guard.equalsAuth}`)
                .join(", ");
            console.log(`  ${detail.name}: ${detail.mode}${guardSummary ? ` (${guardSummary})` : ""}`);
        }
    }
}
export async function fetchNookJson(port: number, path: string, signal?: AbortSignal, maxResponseBytes?: number): Promise<string> {
    let response;
    try {
        response = await fetch(`http://localhost:${port}${path}`, { signal });
    }
    catch (error) {
        if (signal?.aborted) {
            throw error;
        }
        throw new Error(`No Nook dev server answered on http://localhost:${port}. Start one with ${cliCommand} dev --port ${port}, or pass an app id to read a deployed app instead.`);
    }
    if (maxResponseBytes === undefined) {
        if (!response.ok) {
            await response.body?.cancel();
            throw new Error(`The dev server on port ${port} answered ${response.status} for ${path}. Confirm the dev server is running the app you expect, then run the command again.`);
        }
        return response.text();
    }
    return JSON.stringify(await readResponseJson(response, maxResponseBytes, { what: `Reading ${path} from the dev server on port ${port}` }));
}
export async function logsCommand(args: string[]): Promise<void> {
    const [target] = positionals(args);
    if (target) {
        console.log(JSON.stringify(await serverJson(target, "/__nook/logs", args), null, 2));
        return;
    }
    const port = readNumberArg(args, "--port", 3000);
    console.log(await fetchNookJson(port, "/__nook/logs"));
}
export async function dbCommand(args: string[]): Promise<void> {
    const [subcommand, target] = positionals(args);
    const port = readNumberArg(args, "--port", 3000);
    if (subcommand === "list") {
        if (target) {
            console.log(JSON.stringify(await serverJson(target, "/__nook/db/tables", args), null, 2));
            return;
        }
        console.log(await fetchNookJson(port, "/__nook/db/tables"));
        return;
    }
    if (subcommand === "dump") {
        if (target) {
            console.log(JSON.stringify(await serverJson(target, "/__nook/db", args), null, 2));
            return;
        }
        console.log(await fetchNookJson(port, "/__nook/db"));
        return;
    }
    if (subcommand === "export") {
        const controller = new AbortController();
        const onSigint = () => controller.abort(new Error("Database export interrupted by SIGINT."));
        const onSigterm = () => controller.abort(new Error("Database export interrupted by SIGTERM."));
        process.once("SIGINT", onSigint);
        process.once("SIGTERM", onSigterm);
        try {
            const fetchJson = target
                ? await serverJsonClient(target, args, controller.signal, DATABASE_EXPORT_RESPONSE_BYTES_MAX)
                : async (path: string) => JSON.parse(await fetchNookJson(port, path, controller.signal, DATABASE_EXPORT_RESPONSE_BYTES_MAX));
            const outArg = readArg(args, "--out");
            const result = await writeDatabaseExport({
                fetchJson,
                outPath: outArg ? resolve(root, outArg) : undefined,
                outputDirectory: root,
                signal: controller.signal
            });
            console.log(`Exported ${result.total} row${result.total === 1 ? "" : "s"} across ${result.metadata.tables.length} table${result.metadata.tables.length === 1 ? "" : "s"} to ${result.outPath}`);
            for (const table of result.metadata.tables) {
                console.log(`  ${table}: ${result.counts[table]}`);
            }
        }
        finally {
            process.off("SIGINT", onSigint);
            process.off("SIGTERM", onSigterm);
        }
        return;
    }
    usageError(subcommand
        ? `Unknown db subcommand: ${subcommand}. Expected list, dump, or export.`
        : "Expected a db subcommand: list, dump, or export.");
}
