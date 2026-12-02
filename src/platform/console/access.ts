import { html, type Markup } from "../accounts/html.js";
import { clearHostCookie, hostCookie, readHostCookie } from "../cookies.js";
import { hashSecret, issueCredential, newSecret } from "../credentials.js";
import type { PlatformServices, Route } from "../module.js";
import type { AppRecord, Credential } from "../stores.js";
import { clip, since } from "./format.js";
import { PageProblem, redirect, type Guard, type Signed } from "./guard.js";

const TOKEN_NAME_MAX = 64;
/** The cookie that leads the browser from the form post to the one page that shows a new token. */
const NEW_TOKEN_COOKIE = "nook_new_token";
/** How long a new token waits for its page. The redirect follows at once, so this only has to outlast a slow network. */
const NEW_TOKEN_WAIT_MS = 60_000;

/** A new token on its way to its page. It is shown once: reading it removes it. */
type NewToken = { accountId: string; credential: Credential; token: string; app: AppRecord | null; until: number };

export function accessRoutes(services: PlatformServices, guard: Guard): Route[] {
    const { platform, config, log } = services;
    const api = config.origins.api;
    // In memory, keyed by a hash of the cookie: never in an address, never on disk, gone once shown or after a minute.
    const newTokens = new Map<string, NewToken>();

    function keepNewToken(entry: NewToken): string {
        for (const [key, waiting] of newTokens) {
            if (waiting.until <= Date.now()) {
                newTokens.delete(key);
            }
        }
        const handle = newSecret();
        newTokens.set(hashSecret(handle), entry);
        return handle;
    }

    function takeNewToken(signed: Signed): NewToken | null {
        const handle = readHostCookie(signed.request, NEW_TOKEN_COOKIE);
        const key = handle ? hashSecret(handle) : null;
        const entry = key ? newTokens.get(key) : undefined;
        if (!key || !entry) {
            return null;
        }
        newTokens.delete(key);
        return entry.accountId === signed.account.id && entry.until > signed.now ? entry : null;
    }

    function scope(credential: Credential, apps: Map<string, AppRecord>): string {
        if (credential.kind === "session") {
            return "A CLI sign-in, for all your apps";
        }
        if (credential.appId === null) {
            return "For all your apps";
        }
        const app = apps.get(credential.appId);
        return app ? `Only for ${clip(app.name, 60)}` : "Only for an app that no longer exists";
    }

    function accessPage(signed: Signed, options: { error?: string; name?: string; status?: number } = {}): Response {
        const { account, now } = signed;
        const apps = platform.listApps(account.id);
        const byId = new Map(apps.map((app) => [app.id, app]));
        const tokens = platform.listCredentials(account.id).filter((credential) => credential.revokedAt === null && (credential.expiresAt === null || credential.expiresAt > now));
        const notice = signed.url.searchParams.get("done") === "revoked" ? "Token revoked. Whatever used it is refused from now on." : null;
        return guard.page({ title: "Access", place: "access", account, status: options.status, body: html`
<h1>Access</h1>
<p class="quiet">How the CLI and your coding agents reach this server.</p>
${notice ? html`<p class="notice" role="status">${notice}</p>` : ""}

<h2>Connect the CLI</h2>
<p class="quiet">Run this on the machine you deploy from. It opens this console to ask for your approval.</p>
<div class="takeaway"><pre id="connect">nook auth login --api ${api}</pre><button type="button" data-copy="connect" hidden>Copy</button></div>

<h2>Tokens</h2>
${tokens.length === 0 ? html`<p class="empty"><strong>No tokens.</strong> Nothing but this console can act for you. Make a token below for an agent or a script.</p>` : html`
<ul class="rows">
${tokens.map((token) => html`<li>
<p class="what">${clip(token.name, TOKEN_NAME_MAX)}</p>
<p class="about"><span>${scope(token, byId)}</span><span>Made ${since(token.createdAt, now)}</span><span>${token.lastUsedAt === null ? "Never used" : html`Last used ${since(token.lastUsedAt, now)}`}</span>${token.expiresAt === null ? "" : html`<span>Ends ${since(token.expiresAt, now)}</span>`}</p>
<details class="confirm">
<summary>Revoke</summary>
<div>
<p>Whatever uses this token is refused at once. This cannot be undone; you would make a new token.</p>
<form class="inline" method="post" action="/access/tokens/${encodeURIComponent(token.id)}/revoke"><button type="submit" class="danger">Revoke ${clip(token.name, 40)}</button></form>
</div>
</details>
</li>`)}
</ul>`}

<h2 id="new">New token</h2>
<p class="quiet">A token lets an agent or a script deploy and inspect without signing in. It is shown once, right after you make it.</p>
${options.error ? html`<p class="problem" role="alert">${options.error}</p>` : ""}
<form method="post" action="/access/tokens">
<label>Name, so you recognise it later
<input name="name" required maxlength="${TOKEN_NAME_MAX}" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="laptop agent" value="${options.name ?? ""}"></label>
<label>What it may manage
<select name="app" required>
<option value="" selected disabled>Choose what the token may manage</option>
<option value="personal">All my apps</option>
${apps.filter((app) => app.status !== "terminated").map((app) => html`<option value="${app.id}">Only ${clip(app.name, 60)}</option>`)}
</select></label>
<p class="hint">A token for one app limits what the API does with it. Code you deploy still runs inside the server.</p>
<button type="submit" class="primary">Make token</button>
</form>` });
    }

    function createdPage(signed: Signed, entry: NewToken | null): Response {
        const headers = { "set-cookie": clearHostCookie(NEW_TOKEN_COOKIE) };
        if (!entry) {
            return guard.page({ title: "New token", place: "access", account: signed.account, headers, body: html`
<h1>The token was shown already</h1>
<p class="quiet">A new token is shown once, on the page that opens right after you make it. If you did not copy it, revoke it on the Access page and make another.</p>
<p class="pager"><a class="button" href="/access">Back to Access</a></p>` });
        }
        const { credential, token, app } = entry;
        const takeaway = (id: string, text: string, secret: boolean): Markup => html`<div class="takeaway ${secret ? "secret" : "dense"}"><pre id="${id}">${text}</pre><button type="button"${secret ? html` class="primary"` : ""} data-copy="${id}" hidden>Copy</button></div>`;
        return guard.page({ title: "New token", place: "access", account: signed.account, headers, body: html`
<h1>Token made</h1>
<p class="notice" role="status"><strong>Copy it now.</strong> This page is the only time the token is shown. Leave or reload the page and it is gone; you would revoke it and make another.</p>
<h2>${clip(credential.name, TOKEN_NAME_MAX)}</h2>
<p class="quiet">${app ? `Only for ${clip(app.name, 60)}.` : "For all your apps."}</p>
${takeaway("token", token, true)}

<h2>Hand it to an agent or a script</h2>
<p class="quiet">With these two set, every nook command acts as you on this server.</p>
${takeaway("token-env", `export NOOK_API=${api}\nexport NOOK_TOKEN=${token}`, false)}
<p class="pager"><a class="button" href="/access">Done, back to Access</a></p>` });
    }

    return [
        guard.view("/access", "access", "owner", (signed) => accessPage(signed)),
        // A HEAD answer has no body, so only a GET may use up the token and the cookie that leads to it.
        guard.view("/access/tokens/new", "access", "owner", (signed) => signed.request.method === "GET"
            ? createdPage(signed, takeNewToken(signed))
            : guard.page({ title: "New token", place: "access", account: signed.account, body: html`` })),
        guard.action("/access/tokens", "access", "owner", (signed, form) => {
            const name = (form.get("name") ?? "").trim();
            if (!name || name.length > TOKEN_NAME_MAX || /\p{Cc}/u.test(name)) {
                return accessPage(signed, { status: 400, name: name.slice(0, TOKEN_NAME_MAX), error: `Give the token a name of 1 to ${TOKEN_NAME_MAX} characters.` });
            }
            const appId = form.get("app");
            if (form.size !== 2 || !appId) {
                return accessPage(signed, { status: 400, name, error: "Choose one app or All my apps." });
            }
            const app = appId === "personal" ? null : guard.ownedApp(signed.account, appId);
            if (app?.status === "terminated") {
                throw new PageProblem(409, "That app was terminated", "A terminated app takes no new tokens. Make a token for all your apps, or for another app.");
            }
            const { credential, token } = issueCredential(platform, { ownerId: signed.account.id, kind: app ? "app" : "personal", name, appId: app?.id ?? null });
            log.info("created a token", { login: signed.account.login, token: credential.id, kind: credential.kind });
            // A redirect, so reloading the page that shows the token does not post the form again and make a second one.
            const handle = keepNewToken({ accountId: signed.account.id, credential, token, app, until: signed.now + NEW_TOKEN_WAIT_MS });
            return redirect("/access/tokens/new", { "set-cookie": hostCookie(NEW_TOKEN_COOKIE, handle, { sameSite: "Strict", maxAgeSeconds: NEW_TOKEN_WAIT_MS / 1000 }) });
        }),
        guard.action("/access/tokens/{id}/revoke", "access", "owner", (signed) => {
            if (!platform.revokeCredential(signed.params.id, signed.now, signed.account.id)) {
                throw new PageProblem(404, "No such token", "This token is not yours, or it was revoked already.");
            }
            log.info("revoked a token", { login: signed.account.login, token: signed.params.id });
            return redirect("/access?done=revoked");
        })
    ];
}
