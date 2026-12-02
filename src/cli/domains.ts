// Add, list and remove hostnames for the app bound to this directory.
import { domainToASCII } from "node:url";
import { cliCommand } from "../command.js";
import { hasFlag, positionals, resolveAppDir, usageError } from "./args.js";
import { controlApiUrl, readAppBinding } from "./control-api.js";
import { tokenForApi } from "./credentials.js";
import { notAuthenticatedMessage, requestFailedMessage, terminalSafeText } from "./errors.js";
import type { JsonRecord } from "../_core/index.js";
type DomainTarget = {
    api: string;
    appId: string;
    token: string;
};
/** POST /v1/apps/{id}/domains. */
type RegisteredDomain = {
    appId?: string;
    hostname?: string;
    url?: string;
};
/** GET /v1/apps/{id}/domains. */
type DomainList = {
    domains?: {
        hostname: string;
    }[];
};
/** DELETE /v1/apps/{id}/domains/{hostname}. */
type RemovedDomain = {
    hostname?: string;
};
/** A failed request keeps its parsed body for `--json`; a non-JSON body arrives as `{ error: text }`. */
type DomainRequestResult<T> = {
    body: JsonRecord;
    error: string;
    ok: false;
    suggestion: string | undefined;
} | {
    body: T;
    ok: true;
};
function normalizeDomainCommandHostname(value: string): string {
    const raw = String(value ?? "").trim();
    if (!raw) {
        throw new Error(`Expected a hostname, for example ${cliCommand} domains add app.example.com.`);
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || raw.includes("/") || raw.includes("\\") || raw.includes(":") || raw.includes("@")) {
        throw new Error(`Enter a domain like app.example.com, without a scheme, port, or path.`);
    }
    if (raw.includes("*")) {
        throw new Error(`Wildcard domains are not supported. Run ${cliCommand} domains add once per hostname instead.`);
    }
    const hostname = domainToASCII(raw.replace(/\.$/, "").toLowerCase());
    if (!hostname) {
        throw new Error(`${terminalSafeText(JSON.stringify(raw))} is not a hostname. Pass a name like app.example.com, using letters, numbers, hyphens, and dots.`);
    }
    if (hostname.length > 253) {
        throw new Error(`${hostname} is ${hostname.length} characters. DNS caps a hostname at 253, so use a shorter name.`);
    }
    for (const label of hostname.split(".")) {
        if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) {
            throw new Error(`The label ${JSON.stringify(label)} in ${hostname} is not usable. Each dot-separated label must be 1 to 63 characters of letters, numbers, or hyphens, and cannot start or end with a hyphen.`);
        }
    }
    return hostname;
}
async function resolveDomainTarget(args: string[]): Promise<DomainTarget> {
    const appDir = resolveAppDir(undefined);
    const api = controlApiUrl(args);
    const binding = await readAppBinding(appDir);
    if (!binding) {
        throw new Error(`This directory has no deployed app: nook.json does not exist. Run ${cliCommand} deploy from this project first, then manage its domains.`);
    }
    const token = await tokenForApi(api);
    if (!token) {
        throw new Error(notAuthenticatedMessage(api, `Managing domains on app ${binding.appId}`));
    }
    return { api, appId: binding.appId, token };
}
async function requestAppDomains<T>(url: string, token: string, init: RequestInit & {
    headers?: Record<string, string>;
} = {}): Promise<DomainRequestResult<T>> {
    const response = await fetch(url, {
        ...init,
        headers: {
            "Authorization": `Bearer ${token}`,
            ...(init.headers ?? {})
        }
    });
    const text = await response.text();
    let body: JsonRecord;
    try {
        body = text ? JSON.parse(text) : {};
    }
    catch {
        body = { error: text };
    }
    if (!response.ok) {
        return {
            body,
            error: domainRequestErrorMessage(text, response.status, url),
            ok: false,
            suggestion: domainRequestSuggestion(body)
        };
    }
    return { body: body as T, ok: true };
}
// The raw body goes through `requestFailedMessage` so the server's own text
// keeps its recovery step and a body-less failure still gets one. The request
// URL always starts with the resolved server's origin, so a 401 tells the caller
// to sign in against that origin.
function domainRequestErrorMessage(body: string, status: number, url: string): string {
    let api: string | undefined;
    try {
        api = new URL(url).origin;
    }
    catch {
        api = undefined;
    }
    return requestFailedMessage({ api, body, status, what: `${cliCommand} domains` });
}
function domainRequestSuggestion(body: JsonRecord): string | undefined {
    if (body && typeof body === "object" && typeof body.suggestion === "string") {
        return body.suggestion;
    }
    return undefined;
}
async function domainsAddCommand(args: string[], hostname: string): Promise<void> {
    const { api, appId, token } = await resolveDomainTarget(args);
    const normalizedHostname = normalizeDomainCommandHostname(hostname);
    const result = await requestAppDomains<RegisteredDomain>(`${api}/v1/apps/${encodeURIComponent(appId)}/domains`, token, {
        body: JSON.stringify({ hostname: normalizedHostname }),
        headers: { "Content-Type": "application/json" },
        method: "POST"
    });
    if (hasFlag(args, "--json")) {
        console.log(JSON.stringify(result.body, null, 2));
        if (!result.ok) {
            process.exitCode = 1;
        }
        return;
    }
    if (!result.ok) {
        console.error(result.error);
        if (result.suggestion) {
            console.error(result.suggestion);
        }
        process.exitCode = 1;
        return;
    }
    const domain = result.body;
    console.log("Registered domain.");
    console.log(`Domain: ${domain.url ?? domain.hostname ?? normalizedHostname}`);
    console.log(`App id: ${domain.appId ?? appId}`);
}
async function domainsListCommand(args: string[]): Promise<void> {
    const { api, appId, token } = await resolveDomainTarget(args);
    const result = await requestAppDomains<DomainList>(`${api}/v1/apps/${encodeURIComponent(appId)}/domains`, token);
    if (!result.ok) {
        if (hasFlag(args, "--json")) {
            console.log(JSON.stringify(result.body, null, 2));
        }
        else {
            console.error(result.error);
        }
        process.exitCode = 1;
        return;
    }
    if (hasFlag(args, "--json")) {
        console.log(JSON.stringify(result.body, null, 2));
        return;
    }
    const domains = result.body.domains ?? [];
    if (domains.length === 0) {
        console.log("No domains registered.");
        return;
    }
    for (const domain of domains) {
        console.log(domain.hostname);
    }
}
async function domainsRemoveCommand(args: string[], hostname: string): Promise<void> {
    const { api, appId, token } = await resolveDomainTarget(args);
    const normalizedHostname = normalizeDomainCommandHostname(hostname);
    const result = await requestAppDomains<RemovedDomain>(`${api}/v1/apps/${encodeURIComponent(appId)}/domains/${encodeURIComponent(normalizedHostname)}`, token, { method: "DELETE" });
    if (hasFlag(args, "--json")) {
        console.log(JSON.stringify(result.body, null, 2));
        if (!result.ok) {
            process.exitCode = 1;
        }
        return;
    }
    if (!result.ok) {
        console.error(result.error);
        process.exitCode = 1;
        return;
    }
    console.log(`Removed ${result.body.hostname ?? normalizedHostname}.`);
}
export async function domainsCommand(args: string[]): Promise<void> {
    const [subcommand, hostname] = positionals(args);
    if (subcommand === "add") {
        if (!hostname) {
            usageError(`Expected a hostname: ${cliCommand} domains add <hostname>.`);
        }
        await domainsAddCommand(args, hostname);
        return;
    }
    if (subcommand === "list") {
        await domainsListCommand(args);
        return;
    }
    if (subcommand === "remove") {
        if (!hostname) {
            usageError(`Expected a hostname: ${cliCommand} domains remove <hostname>.`);
        }
        await domainsRemoveCommand(args, hostname);
        return;
    }
    usageError(subcommand
        ? `Unknown domains subcommand: ${subcommand}. Expected add, list, or remove.`
        : `Expected a domains subcommand: add, list, or remove.`);
}
