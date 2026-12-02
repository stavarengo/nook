import { createHash } from "node:crypto";
import { isExactLoopbackHostname } from "../../_core/url-policy.js";
import { endBrowserSession, readBrowserSession, startBrowserSession } from "../browser-session.js";
import { isSameOriginRequest } from "../cookies.js";
import { hashSecret, newSecret } from "../credentials.js";
import { json } from "../http.js";
import type { PlatformServices, Route } from "../module.js";
import { verifyPassword } from "../passwords.js";
import { firstRefusal, RateLimiter } from "../rate-limit.js";
import { normalizeLogin } from "../sqlite-stores.js";
import type { Account, SignInSession } from "../stores.js";
import { messagePage, plainPage } from "../console/shell.js";
import { html, readForm } from "./html.js";
import { ID_TOKEN_SECONDS, type SignInTokens } from "./tokens.js";

export const AUTHORIZATION_CODE_MS = 2 * 60 * 1000;
const SIGN_IN_WINDOW_MS = 15 * 60 * 1000;

/** The origin of a client that may sign people in, or null: an active registered app on its own or an alias hostname, or, when NOOK_ALLOW_LOOPBACK_CLIENTS is on, a loopback origin, so `nook dev` on a laptop can sign in against this server. `value` is a URL or an origin. */
export function allowedClientOrigin(services: PlatformServices, value: string): string | null {
    const url = URL.parse(value);
    if (!url || url.username || url.password || (url.protocol !== "https:" && url.protocol !== "http:")) {
        return null;
    }
    if (isExactLoopbackHostname(url.hostname)) {
        return services.config.allowLoopbackClients ? url.origin : null;
    }
    const template = services.config.appUrlTemplate;
    const slug = url.protocol === "https:" ? template.slugFromHost(url.host) : null;
    const app = slug === null ? null : services.platform.getAppBySlug(slug);
    return slug !== null && app?.status === "active" && template.originFor(slug) === url.origin ? url.origin : null;
}

export function redirect(location: string, headers: Record<string, string> = {}): Response {
    return new Response(null, { status: 303, headers: { location, ...headers } });
}

// Far above the longest /authorize return an app sends, which carries a redirect address, a state of up to 256 characters and a challenge.
const MAX_RETURN_CHARS = 4096;

/** A path on `origin` that is safe to send the browser back to after signing in, or null. */
export function safeReturn(value: string | null | undefined, origin: string): string | null {
    if (!value || value.length > MAX_RETURN_CHARS || !value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) {
        return null;
    }
    const url = URL.parse(value, origin);
    // Parsing removes dot segments, tabs and newlines and turns backslashes into slashes, so "/.//host" comes out as "//host", which a browser reads as another host. An encoded slash or backslash in the path is refused too, for anything that decodes it later.
    return url && url.origin === origin && url.pathname.startsWith("/") && !url.pathname.startsWith("//") && !/\\|%2f|%5c/i.test(url.pathname) ? `${url.pathname}${url.search}` : null;
}

function s256(verifier: string): string {
    return createHash("sha256").update(verifier).digest("base64url");
}

function bearer(authorization: string | null): string | null {
    return /^Bearer[ ]+(\S+)[ ]*$/i.exec(authorization ?? "")?.[1] ?? null;
}

export function signInRoutes(services: PlatformServices, tokens: SignInTokens): Route[] {
    const { identity, log } = services;
    // The console's look, without its script: these pages need none.
    const look = { assetOrigin: services.config.origins.console, script: false };
    // Keyed by the client address, so failures from one address cannot lock the owner out from another. Taken from the address outward to the login, so attempts one bucket refuses never count against the next. The bucket for everyone bounds the guesses the server answers per window and sits far above what people need, so a flood from many addresses is not an instant lockout.
    const fromAddress = new RateLimiter({ limit: 100, windowMs: SIGN_IN_WINDOW_MS });
    const everyone = new RateLimiter({ limit: 1000, windowMs: SIGN_IN_WINDOW_MS });
    const perLogin = new RateLimiter({ limit: 10, windowMs: SIGN_IN_WINDOW_MS });

    /** The checked client of an /authorize request, or null when the redirect address or the client id is not allowed. */
    function authorizeClient(params: URLSearchParams): { clientId: string; origin: string; redirectUri: string } | null {
        const redirectUri = params.get("redirect_uri") ?? "";
        const parsed = URL.parse(redirectUri);
        const origin = parsed && !parsed.hash && !redirectUri.includes("#") ? allowedClientOrigin(services, redirectUri) : null;
        const clientId = params.get("client_id");
        return origin && clientId === `origin:${origin}` ? { clientId, origin, redirectUri } : null;
    }

    function clientOfReturn(target: string | null, origin: string): string | null {
        const url = target ? URL.parse(target, origin) : null;
        return url?.pathname === "/authorize" ? authorizeClient(url.searchParams)?.origin ?? null : null;
    }

    /** CORS for the endpoints apps call from the browser: the allowed origin itself, never credentials. The front applies it to every answer. */
    function cors(origin: string | null): Record<string, string> {
        return origin && allowedClientOrigin(services, origin) === origin ? { "access-control-allow-origin": origin, vary: "origin" } : { vary: "origin" };
    }

    function preflight(path: string): Route {
        return {
            method: "OPTIONS",
            path,
            cors,
            handler: () => new Response(null, {
                status: 204,
                headers: { "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type", "access-control-max-age": "600" }
            })
        };
    }

    function signInForm(origin: string, target: string | null, options: { login?: string; error?: string; status?: number; headers?: Record<string, string> } = {}): Response {
        const client = clientOfReturn(target, origin);
        return plainPage("Sign in", html`
<h1>Sign in to Nook</h1>
${client ? html`<p>to continue to <strong>${client}</strong></p>` : ""}
${options.error ? html`<p class="error" role="alert">${options.error}</p>` : ""}
<form method="post" action="/sign-in">
<input type="hidden" name="return" value="${target ?? ""}">
<label for="login">Login</label>
<input id="login" name="login" autocomplete="username" autocapitalize="none" spellcheck="false" required value="${options.login ?? ""}">
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
<button type="submit">Sign in</button>
</form>`, { ...look, status: options.status, headers: options.headers, formTargets: client ? [client] : [] });
    }

    function signedInPage(account: Account): Response {
        return plainPage("Signed in", html`
<h1>Signed in</h1>
<p>You are signed in as <strong>${account.login}</strong>.</p>
<form method="post" action="/sign-out"><button type="submit" class="secondary">Sign out</button></form>`, look);
    }

    function refused(): Response {
        return messagePage("Request refused", "This form must be sent from its own page. Reload the page and try again.", 403, look);
    }

    function tokenResponse(account: Account, session: SignInSession, refreshToken: string, origin: string): Response {
        const { idToken, pairwiseSub } = tokens.issueIdToken(account, session, origin);
        return json({ token_type: "Bearer", id_token: idToken, expires_in: ID_TOKEN_SECONDS, refresh_token: refreshToken, subject: account.id, pairwise_sub: pairwiseSub });
    }

    async function token(request: Request): Promise<Response> {
        const fail = (status: number, error: string, description: string) => json({ error, error_description: description }, { status });
        const form = await readForm(request);
        const clientId = form.get("client_id") ?? "";
        const origin = clientId.startsWith("origin:") ? allowedClientOrigin(services, clientId.slice("origin:".length)) : null;
        const requestOrigin = request.headers.get("origin");
        if (!origin || clientId !== `origin:${origin}` || (requestOrigin !== null && requestOrigin !== origin)) {
            return fail(401, "invalid_client", "This app may not sign people in here.");
        }
        const now = Date.now();
        const grant = form.get("grant_type");
        if (grant === "authorization_code") {
            const code = form.get("code") ?? "";
            const verifier = form.get("code_verifier") ?? "";
            const record = code ? identity.consumeAuthorizationCode(hashSecret(code), now) : null;
            const account = record ? identity.getAccount(record.accountId) : null;
            if (!record || !account || record.clientId !== clientId || record.redirectUri !== form.get("redirect_uri")
                || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || s256(verifier) !== record.codeChallenge) {
                return fail(400, "invalid_grant", "The code is unknown, used, expired, or was issued for another request.");
            }
            const { session, refreshToken } = tokens.startSession({ accountId: account.id, clientId, pii: record.pii }, now);
            return tokenResponse(account, session, refreshToken, origin);
        }
        if (grant === "refresh_token") {
            const presented = form.get("refresh_token") ?? "";
            const sessionId = tokens.refreshTokenSession(presented);
            const session = sessionId ? identity.getSignInSession(sessionId) : null;
            if (!session || session.clientId !== clientId) {
                return fail(400, "invalid_grant", "The refresh token is not valid.");
            }
            const account = identity.getAccount(session.accountId);
            if (session.revokedAt !== null || session.expiresAt <= now || !account) {
                return fail(400, "invalid_grant", "The sign-in session has ended. Sign in again.");
            }
            const found = identity.findSignInSessionByRefreshHash(hashSecret(presented));
            const next = tokens.newRefreshToken(session.id);
            // A genuine token that is not the current one was rotated away already: whoever holds the current one may have stolen it.
            if (found?.session.id !== session.id || found.match !== "current" || !identity.rotateRefreshToken(session.id, hashSecret(presented), hashSecret(next), now)) {
                identity.revokeSignInSession(session.id, now);
                log.warn("a used refresh token was presented again, so its sign-in session was ended", { session: session.id });
                return fail(400, "invalid_grant", "The refresh token was already used. Sign in again.");
            }
            return tokenResponse(account, session, next, origin);
        }
        return fail(400, "unsupported_grant_type", "Use authorization_code or refresh_token.");
    }

    return [
        {
            method: "GET",
            path: "/authorize",
            handler: ({ request, url }) => {
                const client = authorizeClient(url.searchParams);
                if (!client) {
                    return messagePage("Sign-in refused", "The app that sent you here is not allowed to sign people in on this server.", 400, look);
                }
                const state = url.searchParams.get("state");
                const back = (values: Record<string, string>) => {
                    const target = new URL(client.redirectUri);
                    for (const [name, value] of Object.entries(values)) target.searchParams.set(name, value);
                    if (state) target.searchParams.set("state", state);
                    return redirect(target.href);
                };
                const challenge = url.searchParams.get("code_challenge") ?? "";
                if (!state || state.length > 256 || url.searchParams.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
                    return back({ error: "invalid_request" });
                }
                const current = readBrowserSession(identity, request);
                if (!current) {
                    return redirect(`/sign-in?${new URLSearchParams({ return: `${url.pathname}${url.search}` })}`);
                }
                // No consent screen: someone signed in to the platform gets a code for any active app at once, with their name and email unless the app asks for less. That is safe because an owner of this server deploys every app, so no app is a third party. A server that ran apps from other people would have to ask the person to confirm here before issuing the code.
                const code = newSecret();
                identity.createAuthorizationCode({
                    codeHash: hashSecret(code),
                    accountId: current.account.id,
                    clientId: client.clientId,
                    redirectUri: client.redirectUri,
                    codeChallenge: challenge,
                    pii: url.searchParams.get("pii") !== "false",
                    expiresAt: Date.now() + AUTHORIZATION_CODE_MS
                });
                return back({ code });
            }
        },
        { method: "POST", path: "/token", cors, handler: ({ request }) => token(request) },
        preflight("/token"),
        {
            method: "POST",
            path: "/revoke",
            cors,
            handler: async ({ request }) => {
                const form = await readForm(request);
                const clientId = form.get("client_id") ?? "";
                const requestOrigin = request.headers.get("origin");
                if (!clientId.startsWith("origin:") || (requestOrigin !== null && clientId !== `origin:${requestOrigin}`)) {
                    return json({ error: "invalid_client" }, { status: 401 });
                }
                const sessionId = tokens.refreshTokenSession(form.get("token") ?? "");
                const session = sessionId ? identity.getSignInSession(sessionId) : null;
                if (session && session.clientId === clientId) {
                    identity.revokeSignInSession(session.id, Date.now());
                }
                return new Response(null, { status: 200 });
            }
        },
        preflight("/revoke"),
        {
            method: "POST",
            path: "/session/check",
            handler: ({ request }) => {
                const token = bearer(request.headers.get("authorization"));
                const origin = request.headers.get("origin");
                const answer = token && origin ? tokens.checkSession({ origin, token }) : { status: "login_required", reason: "invalid_token" } as const;
                return json(answer, { status: answer.status === "active" ? 200 : 401 });
            }
        },
        { method: "GET", path: "/.well-known/jwks.json", cors, handler: () => json(tokens.service.jwks()) },
        {
            method: "GET",
            path: "/sign-in",
            handler: ({ request, url, origin }) => {
                const target = safeReturn(url.searchParams.get("return"), origin);
                const current = readBrowserSession(identity, request);
                if (current) {
                    return target ? redirect(target) : signedInPage(current.account);
                }
                return signInForm(origin, target);
            }
        },
        {
            method: "POST",
            path: "/sign-in",
            handler: async ({ request, origin, clientAddress }) => {
                if (!isSameOriginRequest(request, origin)) {
                    return refused();
                }
                const form = await readForm(request);
                const login = normalizeLogin(form.get("login") ?? "").slice(0, 128);
                const target = safeReturn(form.get("return"), origin);
                const loginKey = `${clientAddress} ${login}`;
                const limited = firstRefusal(() => fromAddress.take(clientAddress), () => everyone.take("all"), () => perLogin.take(loginKey));
                if (limited) {
                    const minutes = Math.max(1, Math.ceil((limited.resetAt - Date.now()) / 60_000));
                    return signInForm(origin, target, { login, status: 429, error: `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`, headers: { "retry-after": String(minutes * 60) } });
                }
                const account = identity.findAccountByLogin(login);
                if (!await verifyPassword(form.get("password") ?? "", account ? identity.getPasswordHash(account.id) : null) || !account) {
                    // An unknown login is not logged: people type their password into that field by mistake.
                    log.warn("sign-in refused", account ? { login: account.login } : {});
                    return signInForm(origin, target, { login, status: 401, error: "Wrong login or password." });
                }
                perLogin.reset(loginKey);
                const previous = readBrowserSession(identity, request);
                if (previous) {
                    identity.revokeBrowserSession(previous.session.id, Date.now());
                }
                log.info("signed in", { login: account.login });
                return redirect(target ?? "/sign-in", { "set-cookie": startBrowserSession(identity, account.id).setCookie });
            }
        },
        {
            method: "POST",
            path: "/sign-out",
            handler: ({ request, origin }) => isSameOriginRequest(request, origin)
                ? redirect("/sign-in", { "set-cookie": endBrowserSession(identity, request) })
                : refused()
        }
    ];
}
