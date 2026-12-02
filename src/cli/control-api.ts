import { readFile, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { errorMessage, isEnoent, type JsonValue } from "../_core/index.js";
import { cliCommand } from "../command.js";
import { readBoundedResponseText, type TextResponse } from "../response-body.js";
import { readArg, root } from "./args.js";
import { savedSignInApis } from "./credentials.js";
import { requestFailedMessage } from "./errors.js";
/** True for the hostnames `nook dev` and a server on this machine listen on. */
export function isLocalHostname(hostname: string): boolean {
    const normalized = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
    return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1" || normalized.endsWith(".localhost");
}
function normalizeControlApiOrigin(value: string): string {
    let url: URL;
    try {
        url = new URL(String(value ?? ""));
    }
    catch {
        throw new Error(`--api got ${value ? JSON.stringify(value) : "an empty value"}, which is not a URL. Pass an origin like --api https://api.example.com.`);
    }
    if (url.username ||
        url.password ||
        (url.pathname && url.pathname !== "/") ||
        url.search ||
        url.hash ||
        (url.protocol !== "https:" && !(url.protocol === "http:" && isLocalHostname(url.hostname)))) {
        throw new Error(`--api got ${JSON.stringify(value)}, which is not a bare origin. Pass an HTTPS origin with no credentials, path, query, or fragment, like --api https://api.example.com. HTTP is allowed only for localhost.`);
    }
    return url.origin;
}
/**
 * The Nook server named by `--api`, then `NOOK_API`, then the only server
 * with a saved sign-in. Empty when none of them names exactly one server.
 */
export function configuredControlApiUrl(args: string[]): string {
    const named = readArg(args, "--api", process.env.NOOK_API || undefined);
    if (named !== undefined) {
        return canonicalControlApiUrl(named);
    }
    const saved = savedSignInApis();
    return saved.length === 1 ? canonicalControlApiUrl(saved[0]) : "";
}
/** Like `configuredControlApiUrl`, but a command that needs the server fails here, before any request. */
export function controlApiUrl(args: string[]): string {
    const api = configuredControlApiUrl(args);
    if (api) {
        return api;
    }
    const saved = savedSignInApis();
    throw new Error(saved.length > 1
        ? `You are signed in to several Nook servers (${saved.join(", ")}), so this command does not know which one to use. Pass --api <url> or set NOOK_API=<url>.`
        : `No Nook server is configured. Pass --api <url>, set NOOK_API=<url>, or sign in once with ${cliCommand} auth login --api <url> so later commands use that server.`);
}
export function normalizeAppUrl(value: string | undefined): string {
    if (!value) {
        return "";
    }
    try {
        return new URL(value).href.replace(/\/+$/g, "");
    }
    catch {
        return String(value).replace(/\/+$/g, "");
    }
}
export function canonicalControlApiUrl(value: string | undefined): string {
    return value ? normalizeControlApiOrigin(value) : "";
}
/**
 * Read a control API response. `context.what` names the operation so a failure
 * reads as "nook apps list failed with HTTP 401: ..." instead of a bare status.
 */
export async function readResponseJson(response: TextResponse, maxBytes?: number, context: {
    api?: string;
    next?: string;
    what?: string;
} = {}): Promise<unknown> {
    const body = maxBytes === undefined ? await response.text() : await readBoundedResponseText(response, maxBytes);
    if (!response.ok) {
        throw new Error(requestFailedMessage({
            api: context.api,
            body,
            next: context.next,
            status: response.status,
            what: context.what ?? "Nook API request"
        }));
    }
    return JSON.parse(body);
}
function appBindingPath(appDir: string): string {
    return resolve(appDir, "nook.json");
}
export async function readAppBinding(appDir: string): Promise<{
    appId: string;
} | null> {
    try {
        const parsed: JsonValue = JSON.parse(await readFile(appBindingPath(appDir), "utf8"));
        const appId = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed.appId : undefined;
        if (typeof appId !== "string" || !/^app_[A-Za-z0-9_-]+$/.test(appId.trim())) {
            throw new Error(`Expected an app id like {"appId": "app_123"}`);
        }
        return { appId: appId.trim() };
    }
    catch (error) {
        if (isEnoent(error)) {
            return null;
        }
        throw new Error(`Unable to read the app binding at ${appBindingPath(appDir)}: ${errorMessage(error)}. Fix the file to update the existing app, or delete it to create a new app. Then run ${cliCommand} deploy again.`);
    }
}
export async function writeAppBinding(appDir: string, binding: {
    appId: string;
}): Promise<void> {
    await writeFile(appBindingPath(appDir), `${JSON.stringify({ appId: binding.appId }, null, 2)}\n`);
}
export function defaultArtifactPath(appDir: string): string {
    return resolve(root, ".nook/artifacts", `${basename(appDir)}.json`);
}
