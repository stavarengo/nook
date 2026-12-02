// Shared by the accounts tests: the real server with its modules, and a browser's side of the sign-in pages and the OAuth endpoints over HTTP.
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { parseConfig } from "../../dist/platform/config.js";
import { createLogger } from "../../dist/platform/log.js";
import { platformModules } from "../../dist/platform/modules.js";
import { hashPassword } from "../../dist/platform/passwords.js";
import { startPlatformServer, type RunningPlatform } from "../../dist/platform/serve.js";
import type { Account, AppRecord } from "../../dist/platform/stores.js";
import { OWNER_PASSWORD, http, makeTempDir, type HttpResult } from "./helpers.ts";

export const PLATFORM = "https://nook.example.test";
export const PLATFORM_HOST = "nook.example.test";
export const APP_ORIGIN = "https://notes-nook.example.test";
export const MEMBER_PASSWORD = "member password that is long";

export type AccountsServer = RunningPlatform & { dataDir: string; logs: Record<string, unknown>[]; owner: Account; member: Account; app: AppRecord };

/** The server with every registered module, owner `robin`, member `kim`, and an app `notes` at APP_ORIGIN. `settings` adds NOOK_* settings. */
export async function startAccountsServer(settings: Record<string, string> = {}): Promise<AccountsServer> {
    const dataDir = join(makeTempDir(), "data");
    const logs: Record<string, unknown>[] = [];
    const config = parseConfig({ NOOK_PUBLIC_URL: PLATFORM, NOOK_APP_URL_TEMPLATE: "https://{app}-nook.example.test", NOOK_DATA_DIR: dataDir, NOOK_PORT: "0", ...settings });
    const running = await startPlatformServer({
        config,
        env: { NOOK_OWNER_LOGIN: "robin", NOOK_OWNER_PASSWORD: OWNER_PASSWORD },
        modules: platformModules,
        log: createLogger((line) => logs.push(JSON.parse(line) as Record<string, unknown>)),
        stopGraceMs: 1000
    });
    const { identity, platform: store } = running.services;
    const owner = identity.findAccountByLogin("robin")!;
    const member = identity.createAccount({ login: "kim", role: "member", email: "kim@example.test", emailVerified: true, passwordHash: await hashPassword(MEMBER_PASSWORD) });
    const app = store.createApp({ ownerId: owner.id, slug: "notes", name: "Notes" });
    return Object.assign(running, { dataDir, logs, owner, member, app });
}

type Request = { method?: string; headers?: Record<string, string>; body?: string };

/** One request to the platform host. */
export function platform(port: number, path: string, options: Request = {}): Promise<HttpResult> {
    return http(port, PLATFORM_HOST, path, options);
}

/** A form post as a browser sends it from a page of `origin`, the platform by default. */
export function formPost(port: number, path: string, fields: Record<string, string> | URLSearchParams, options: { cookie?: string; origin?: string; site?: string; forwardedFor?: string } = {}): Promise<HttpResult> {
    return platform(port, path, {
        method: "POST",
        headers: {
            "content-type": "application/x-www-form-urlencoded",
            origin: options.origin ?? PLATFORM,
            "sec-fetch-site": options.site ?? "same-origin",
            ...(options.cookie ? { cookie: options.cookie } : {}),
            ...(options.forwardedFor ? { "x-forwarded-for": options.forwardedFor } : {})
        },
        body: new URLSearchParams(fields).toString()
    });
}

/** The `name=value` pair of the session cookie a response sets. */
export function sessionCookie(result: HttpResult): string {
    const header = ([] as string[]).concat(result.headers["set-cookie"] ?? []).find((value) => value.startsWith("__Host-nook_session="));
    if (!header) throw new Error(`No session cookie was set (HTTP ${result.status}).`);
    return header.split(";")[0];
}

export async function signInBrowser(port: number, login: string, password: string): Promise<string> {
    const result = await formPost(port, "/sign-in", { login, password, return: "" });
    if (result.status !== 303) throw new Error(`Sign-in as ${login} answered ${result.status}: ${result.body}`);
    return sessionCookie(result);
}

export function pkce(): { verifier: string; challenge: string } {
    const verifier = randomBytes(48).toString("base64url");
    return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

export function authorizeQuery(fields: { origin: string; challenge: string; clientId?: string; redirectUri?: string; state?: string; pii?: string }): string {
    return new URLSearchParams({
        client_id: fields.clientId ?? `origin:${fields.origin}`,
        redirect_uri: fields.redirectUri ?? `${fields.origin}/auth/callback`,
        state: fields.state ?? "s".repeat(32),
        code_challenge: fields.challenge,
        code_challenge_method: "S256",
        pii: fields.pii ?? "true"
    }).toString();
}

export type TokenSet = { id_token: string; refresh_token: string; subject: string; pairwise_sub: string; expires_in: number; token_type: string };

export function tokenRequest(port: number, fields: Record<string, string>, origin?: string): Promise<HttpResult> {
    return platform(port, "/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", ...(origin ? { origin } : {}) },
        body: new URLSearchParams(fields).toString()
    });
}

/** The whole authorization-code flow for a signed-in browser, over HTTP. */
export async function signInToApp(port: number, cookie: string, origin = APP_ORIGIN, pii = "true"): Promise<TokenSet> {
    const { verifier, challenge } = pkce();
    const authorized = await platform(port, `/authorize?${authorizeQuery({ origin, challenge, pii })}`, { headers: { cookie } });
    const code = URL.parse(String(authorized.headers.location))?.searchParams.get("code");
    if (authorized.status !== 303 || !code) throw new Error(`/authorize answered ${authorized.status} ${authorized.headers.location ?? authorized.body}`);
    const exchanged = await tokenRequest(port, { grant_type: "authorization_code", code, code_verifier: verifier, client_id: `origin:${origin}`, redirect_uri: `${origin}/auth/callback` }, origin);
    if (exchanged.status !== 200) throw new Error(`/token answered ${exchanged.status}: ${exchanged.body}`);
    return JSON.parse(exchanged.body) as TokenSet;
}

export function claimsOf(token: string): Record<string, unknown> {
    return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")) as Record<string, unknown>;
}

/** Sends fetch calls for `host` to the server on `port` with that Host header, the way the proxy in front of nook does. */
export function routeFetchTo(port: number, host: string): () => void {
    const previous = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
        const request = input instanceof Request ? input : new Request(String(input), init);
        const url = new URL(request.url);
        if (url.host !== host) return previous(input, init);
        const headers: Record<string, string> = {};
        request.headers.forEach((value, name) => { headers[name] = value; });
        const result = await http(port, host, `${url.pathname}${url.search}`, { method: request.method, headers, body: request.body ? await request.text() : undefined });
        return toResponse(result);
    };
    return () => { globalThis.fetch = previous; };
}

export function toResponse(result: HttpResult): Response {
    const headers = new Headers();
    for (const [name, value] of Object.entries(result.headers)) {
        for (const item of ([] as string[]).concat(value ?? [])) headers.append(name, item);
    }
    return new Response([204, 304].includes(result.status) ? null : result.body, { status: result.status, headers });
}
