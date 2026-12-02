import { randomInt } from "node:crypto";
import { readBrowserSession } from "../browser-session.js";
import { isSameOriginRequest } from "../cookies.js";
import { authenticateBearer, hashSecret, noPrincipalReason, issueCredential, newCredentialToken, newSecret, type Principal } from "../credentials.js";
import { HttpError, json, readJson } from "../http.js";
import type { PlatformServices, Route } from "../module.js";
import { firstRefusal, RateLimiter, rateLimitedResponse } from "../rate-limit.js";
import type { Account, Credential } from "../stores.js";
import { messagePage, plainPage } from "../console/shell.js";
import { html, readForm } from "./html.js";
import { redirect } from "./sign-in.js";

export const CLI_SIGN_IN_MS = 10 * 60 * 1000;
export const CLI_POLL_SECONDS = 2;
export const CLI_SESSION_CREDENTIAL_MS = 90 * 24 * 60 * 60 * 1000;
export const CLI_APPROVAL_PATH = "/cli/approve";
const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ23456789";
const TOKEN_NAME_MAX = 64;

function newUserCode(): string {
    const pick = () => USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)];
    return `${Array.from({ length: 4 }, pick).join("")}-${Array.from({ length: 4 }, pick).join("")}`;
}

/** A code as a person may type it, in the stored form `XXXX-XXXX`. */
function normalizeUserCode(value: string | null): string {
    const compact = (value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    return compact.length === 8 ? `${compact.slice(0, 4)}-${compact.slice(4)}` : "";
}

function iso(time: number | null): string | null {
    return time === null ? null : new Date(time).toISOString();
}

function publicUser(account: { id: string; login: string; email?: string | null; displayName?: string | null; role: string }) {
    return { id: account.id, login: account.login, email: account.email ?? null, displayName: account.displayName ?? null, role: account.role };
}

function publicToken(credential: Credential, current: string) {
    return {
        id: credential.id,
        kind: credential.kind,
        name: credential.name,
        appId: credential.appId,
        createdAt: iso(credential.createdAt),
        expiresAt: iso(credential.expiresAt),
        lastUsedAt: iso(credential.lastUsedAt),
        current: credential.id === current
    };
}

/** The CLI sign-in approval page, which needs the browser session, and the account routes of the control API, which never read a cookie. */
export function controlRoutes(services: PlatformServices): { signIn: Route[]; api: Route[] } {
    const { identity, platform, log } = services;
    // The console's look, without its script: these pages need none.
    const look = { assetOrigin: services.config.origins.console, script: false };
    const cliSignInsFromAddress = new RateLimiter({ limit: 20, windowMs: CLI_SIGN_IN_MS });
    const cliSignIns = new RateLimiter({ limit: 200, windowMs: CLI_SIGN_IN_MS });

    /** The owner behind the bearer credential. Every account route but the CLI sign-in itself goes through here. */
    function owner(request: Request): Principal {
        const authorization = request.headers.get("authorization");
        const principal = authenticateBearer(services, authorization);
        if (!principal) {
            throw new HttpError(401, noPrincipalReason(services.platform, authorization));
        }
        if (principal.role !== "owner") {
            throw new HttpError(403, "Only an owner can use the control API.");
        }
        return principal;
    }

    function tokenManager(request: Request): Principal {
        const principal = owner(request);
        if (principal.appId !== null) {
            throw new HttpError(403, "A token limited to one app cannot manage tokens.");
        }
        return principal;
    }

    // The person types the code: a code taken from a link would let anyone send the owner a link that approves with one click.
    function approvalPage(account: Account): Response {
        return plainPage("Approve CLI sign-in", html`
<h1>Approve CLI sign-in</h1>
<p>Approve only if you just ran <strong>nook auth login</strong> yourself.</p>
<p>The CLI will act as <strong>${account.login}</strong> until you revoke it with nook token revoke or nook auth logout.</p>
<form method="post" action="${CLI_APPROVAL_PATH}">
<label for="code">Code shown in your terminal</label>
<input id="code" name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" required>
<button type="submit">Approve</button>
</form>`, look);
    }

    const expired = () => messagePage("Code not valid", "This code is unknown, expired or already used. Run nook auth login again.", 410, look);
    const memberRefused = () => messagePage("Not allowed", "Only an owner can sign in the CLI.", 403, look);

    const signIn: Route[] = [
        {
            method: "GET",
            path: CLI_APPROVAL_PATH,
            handler: ({ request }) => {
                const current = readBrowserSession(identity, request);
                if (!current) {
                    return redirect(`/sign-in?${new URLSearchParams({ return: CLI_APPROVAL_PATH })}`);
                }
                return current.account.role === "owner" ? approvalPage(current.account) : memberRefused();
            }
        },
        {
            method: "POST",
            path: CLI_APPROVAL_PATH,
            handler: async ({ request, origin }) => {
                if (!isSameOriginRequest(request, origin)) {
                    return messagePage("Request refused", "This form must be sent from its own page. Reload the page and try again.", 403, look);
                }
                const current = readBrowserSession(identity, request);
                if (!current) {
                    return messagePage("Signed out", "Your sign-in ended. Open the link from your terminal again.", 401, look);
                }
                if (current.account.role !== "owner") {
                    return memberRefused();
                }
                const code = normalizeUserCode((await readForm(request)).get("code"));
                const pending = code ? platform.findCliSignInByUserCode(code) : null;
                if (!pending || !platform.approveCliSignIn(pending.id, current.account.id, Date.now())) {
                    return expired();
                }
                log.info("approved a CLI sign-in", { login: current.account.login });
                return messagePage("CLI signed in", "Approved. Return to your terminal.", 200, look);
            }
        }
    ];

    const api: Route[] = [
        {
            method: "POST",
            path: "/v1/auth/cli-sessions",
            handler: ({ clientAddress }) => {
                const limited = firstRefusal(() => cliSignInsFromAddress.take(clientAddress), () => cliSignIns.take("all"));
                if (limited) {
                    return rateLimitedResponse(limited, "cli-sign-in", "Too many CLI sign-ins were started. Wait and try again.");
                }
                const pollSecret = newSecret();
                const expiresAt = Date.now() + CLI_SIGN_IN_MS;
                for (let attempt = 0; ; attempt += 1) {
                    const userCode = newUserCode();
                    if (platform.findCliSignInByUserCode(userCode) && attempt < 5) {
                        continue;
                    }
                    const created = platform.createCliSignIn({ userCode, pollSecretHash: hashSecret(pollSecret), expiresAt });
                    return json({
                        sessionId: created.id,
                        code: userCode,
                        verificationUrl: `${services.config.origins.signIn}${CLI_APPROVAL_PATH}`,
                        pollSecret,
                        expiresAt: iso(expiresAt),
                        intervalSeconds: CLI_POLL_SECONDS
                    }, { status: 201 });
                }
            }
        },
        {
            method: "POST",
            path: "/v1/auth/cli-sessions/{id}/exchange",
            handler: async ({ request, params }) => {
                const body = await readJson(request);
                const pollSecret = body !== null && typeof body === "object" && "pollSecret" in body ? body.pollSecret : undefined;
                if (typeof pollSecret !== "string" || !pollSecret) {
                    throw new HttpError(400, "Send the pollSecret the sign-in was created with.");
                }
                const token = newCredentialToken("session");
                const exchange = platform.exchangeCliSignIn(params.id, hashSecret(pollSecret), Date.now(), {
                    kind: "session",
                    name: "CLI sign-in",
                    appId: null,
                    secretHash: hashSecret(token),
                    expiresAt: Date.now() + CLI_SESSION_CREDENTIAL_MS
                });
                if (exchange.status === "gone") {
                    throw new HttpError(410, "This CLI sign-in is unknown, expired or already used.");
                }
                if (exchange.status === "pending") {
                    return json({ status: "pending" });
                }
                const account = identity.getAccount(exchange.accountId);
                return json({ status: "approved", token, user: account ? publicUser(account) : undefined });
            }
        },
        {
            method: "DELETE",
            path: "/v1/auth/session",
            handler: ({ request }) => {
                const principal = owner(request);
                platform.revokeCredential(principal.credentialId, Date.now(), principal.accountId);
                return json({ id: principal.credentialId, revoked: true });
            }
        },
        {
            method: "GET",
            path: "/v1/me",
            handler: ({ request }) => {
                const principal = owner(request);
                const account = identity.getAccount(principal.accountId)!;
                return json({ user: publicUser(account), credential: { id: principal.credentialId, kind: principal.kind, appId: principal.appId } });
            }
        },
        {
            method: "GET",
            path: "/v1/me/tokens",
            handler: ({ request }) => {
                const principal = tokenManager(request);
                const now = Date.now();
                const active = platform.listCredentials(principal.accountId).filter((credential) => credential.revokedAt === null && (credential.expiresAt === null || credential.expiresAt > now));
                return json({ tokens: active.map((credential) => publicToken(credential, principal.credentialId)) });
            }
        },
        {
            method: "POST",
            path: "/v1/me/tokens",
            handler: async ({ request }) => {
                const principal = tokenManager(request);
                const fields = await readJson(request, { uniqueFlatFields: true }) as Record<string, unknown>;
                const name = typeof fields.name === "string" ? fields.name.trim() : "";
                if (!name || name.length > TOKEN_NAME_MAX || /\p{Cc}/u.test(name)) {
                    throw new HttpError(400, `Give the token a name of 1 to ${TOKEN_NAME_MAX} characters.`);
                }
                const unknown = Object.keys(fields).filter((key) => key !== "name" && key !== "appId");
                if (unknown.length > 0) {
                    throw new HttpError(400, `A token request takes name and appId, not ${unknown.join(", ")}. Send only those two fields.`);
                }
                if (!Object.hasOwn(fields, "appId")) {
                    throw new HttpError(400, "Pass appId: null for a personal token, or an app id for an app token.");
                }
                const appId = fields.appId;
                if (appId !== null && typeof appId !== "string") {
                    throw new HttpError(400, "appId must be an app id or null.");
                }
                const app = appId === null ? null : platform.getApp(appId);
                if (appId !== null && (!app || app.ownerId !== principal.accountId || app.status === "terminated")) {
                    throw new HttpError(404, `You have no app ${appId}.`);
                }
                const { credential, token } = issueCredential(platform, { ownerId: principal.accountId, kind: app ? "app" : "personal", name, appId: app?.id ?? null });
                log.info("created a token", { login: principal.login, token: credential.id, kind: credential.kind });
                return json({ id: credential.id, name, kind: credential.kind, appId: credential.appId, expiresAt: iso(credential.expiresAt), token }, { status: 201 });
            }
        },
        {
            method: "DELETE",
            path: "/v1/me/tokens/{id}",
            handler: ({ request, params }) => {
                const principal = tokenManager(request);
                if (!platform.revokeCredential(params.id, Date.now(), principal.accountId)) {
                    throw new HttpError(404, "Token not found.");
                }
                return json({ id: params.id, revoked: true });
            }
        }
    ];

    return { signIn, api };
}
