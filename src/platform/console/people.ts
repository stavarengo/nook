import { html } from "../accounts/html.js";
import { endBrowserSession, startBrowserSession } from "../browser-session.js";
import { activeCredentials, changePassword } from "../credentials.js";
import type { PlatformServices, Route } from "../module.js";
import { hashPassword, passwordProblem, verifyPassword, MIN_PASSWORD_LENGTH } from "../passwords.js";
import { RateLimiter } from "../rate-limit.js";
import { assertValidLogin, normalizeLogin } from "../sqlite-stores.js";
import type { Account } from "../stores.js";
import { clip, since } from "./format.js";
import { PageProblem, redirect, type Guard, type Signed } from "./guard.js";

const NAME_CHARS = 120;
const EMAIL_MAX = 254;

const NOTICES: Record<string, string> = {
    created: "Member added. Give them their login and password; they can change the password after signing in.",
    reset: "Password changed. That person is signed out of this console and of every app.",
    changed: "Password changed. Every other browser, app and CLI you were signed in to has been signed out."
};

export function peopleRoutes(services: PlatformServices, guard: Guard): Route[] {
    const { identity, log } = services;
    const ownPassword = new RateLimiter({ limit: 10, windowMs: 15 * 60 * 1000 });

    const shownName = (account: Account) => clip(account.displayName ?? account.login, NAME_CHARS);

    function peoplePage(signed: Signed, options: { error?: string; login?: string; email?: string; status?: number } = {}): Response {
        const { account, now } = signed;
        const accounts = identity.listAccounts().sort((left, right) => Number(right.id === account.id) - Number(left.id === account.id));
        const notice = NOTICES[signed.url.searchParams.get("done") ?? ""];
        return guard.page({ title: "People", place: "people", account, status: options.status, body: html`
<h1>People</h1>
<p class="quiet">Everyone who can sign in on this server. A member signs in to your apps; an owner also deploys and manages.</p>
${notice ? html`<p class="notice" role="status">${notice}</p>` : ""}
<ul class="rows">
${accounts.map((person) => html`<li>
<p class="what">${shownName(person)}${person.id === account.id ? html` <span class="quiet">(you)</span>` : ""}</p>
<p class="about"><span>${person.role === "owner" ? "Owner" : "Member"}</span>${person.displayName ? html`<span class="literal">${person.login}</span>` : ""}${person.email ? html`<span>${clip(person.email, NAME_CHARS)}</span>` : ""}<span>Added ${since(person.createdAt, now)}</span></p>
${person.id === account.id ? html`<p class="about"><a href="/account">Change your password on the You page</a></p>`
        : person.role === "owner" ? html`<p class="about">Another owner's password is reset on the server itself: <code>nook admin account reset-password --login ${person.login}</code></p>`
        : html`<details class="confirm">
<summary>Reset password</summary>
<div>
<p>Sets a new password and signs ${shownName(person)} out of this console and every app.</p>
<form method="post" action="/people/${encodeURIComponent(person.id)}/password">
<label>New password for ${person.login}
<input name="password" type="password" required minlength="${MIN_PASSWORD_LENGTH}" autocomplete="new-password"></label>
<p class="hint">At least ${MIN_PASSWORD_LENGTH} characters.</p>
<button type="submit" class="danger">Set new password</button>
</form>
</div>
</details>`}
</li>`)}
</ul>

<h2 id="new">Add a member</h2>
<p class="quiet">For someone who should use your apps. Owners are added on the server itself with <code>nook admin account create</code>.</p>
${options.error ? html`<p class="problem" role="alert">${options.error}</p>` : ""}
<form method="post" action="/people">
<label>Login
<input name="login" required maxlength="63" autocomplete="off" autocapitalize="none" spellcheck="false" value="${options.login ?? ""}"></label>
<p class="hint">Lowercase letters, digits, dots, dashes or underscores.</p>
<label>Email, if apps should see one
<input name="email" type="email" maxlength="${EMAIL_MAX}" autocomplete="off" value="${options.email ?? ""}"></label>
<label>Password
<input name="password" type="password" required minlength="${MIN_PASSWORD_LENGTH}" autocomplete="new-password"></label>
<p class="hint">At least ${MIN_PASSWORD_LENGTH} characters.</p>
<button type="submit" class="primary">Add member</button>
</form>` });
    }

    function accountPage(signed: Signed, options: { error?: string; status?: number } = {}): Response {
        const { account } = signed;
        const notice = NOTICES[signed.url.searchParams.get("done") ?? ""];
        const kept = notice === NOTICES.changed ? activeCredentials(services.platform, account.id, signed.now) : [];
        return guard.page({ title: "You", place: "account", account, status: options.status, body: html`
<h1 class="clamp">${shownName(account)}</h1>
<p class="quiet">${account.role === "owner"
        ? "You are an owner of this server."
        : "You are a member of this server: you can sign in to its apps. The owner looks after the apps and accounts."}</p>
${notice ? html`<p class="notice" role="status">${notice}</p>` : ""}
${kept.length > 0 ? html`<p class="notice">These tokens still work: ${kept.map((credential) => clip(credential.name, NAME_CHARS)).join(", ")}. Revoke any you did not create on <a href="/access">Access</a>.</p>` : ""}
<dl class="facts">
<dt>Login</dt>
<dd class="literal">${account.login}</dd>
${account.email ? html`<dt>Email</dt><dd>${clip(account.email, NAME_CHARS)}</dd>` : ""}
</dl>

<h2>Change your password</h2>
<p class="quiet">Changing it signs you out everywhere else: other browsers, every app and the CLI. Tokens stay until you revoke them.</p>
${options.error ? html`<p class="problem" role="alert">${options.error}</p>` : ""}
<form method="post" action="/account/password">
<input type="hidden" name="username" autocomplete="username" value="${account.login}">
<label>Current password
<input name="current" type="password" required autocomplete="current-password"></label>
<label>New password
<input name="password" type="password" required minlength="${MIN_PASSWORD_LENGTH}" autocomplete="new-password"></label>
<p class="hint">At least ${MIN_PASSWORD_LENGTH} characters.</p>
<button type="submit" class="primary">Change password</button>
</form>

<h2>Sign out</h2>
<p class="quiet">Signs this browser out of the console. Apps you opened stay signed in until you sign out of each.</p>
<form method="post" action="/account/sign-out"><button type="submit">Sign out</button></form>` });
    }

    return [
        guard.view("/people", "people", "owner", (signed) => peoplePage(signed)),
        guard.action("/people", "people", "owner", async (signed, form) => {
            const login = normalizeLogin(form.get("login") ?? "").slice(0, 128);
            const email = (form.get("email") ?? "").trim().slice(0, EMAIL_MAX);
            const password = form.get("password") ?? "";
            const refuse = (error: string) => peoplePage(signed, { status: 400, login, email, error });
            try {
                assertValidLogin(login);
            }
            catch {
                return refuse("A login is 1 to 63 lowercase letters, digits, dots, dashes or underscores, and starts with a letter or digit.");
            }
            if (email && !/^[^\s@]+@[^\s@]+$/.test(email)) {
                return refuse("That email address is not one. Leave the field empty if they have none.");
            }
            if (identity.findAccountByLogin(login)) {
                return refuse(`The login ${login} is taken. Pick another, or reset that person's password in the list above.`);
            }
            const problem = passwordProblem(password);
            if (problem) {
                return refuse(`The password ${problem}`);
            }
            const created = identity.createAccount({ login, role: "member", email: email || null, passwordHash: await hashPassword(password) });
            log.info("created a member from the console", { login: signed.account.login, member: created.login });
            return redirect("/people?done=created");
        }),
        guard.action("/people/{id}/password", "people", "owner", async (signed, form) => {
            const person = identity.getAccount(signed.params.id);
            if (!person) {
                throw new PageProblem(404, "No such account", "This account no longer exists.");
            }
            if (person.id === signed.account.id || person.role === "owner") {
                throw new PageProblem(403, "Not from here", person.id === signed.account.id
                    ? "Change your own password on the You page, where the current one is asked for."
                    : `An owner's password is reset on the server itself: nook admin account reset-password --login ${person.login}`);
            }
            const problem = passwordProblem(form.get("password") ?? "");
            if (problem) {
                throw new PageProblem(400, "Password not changed", `The new password ${problem} Nothing was changed; go back and try a longer one.`);
            }
            changePassword(services, person.id, await hashPassword(form.get("password") ?? ""), Date.now());
            log.info("reset a password from the console", { login: signed.account.login, member: person.login });
            return redirect("/people?done=reset");
        }),
        guard.view("/account", "account", "anyone", (signed) => accountPage(signed)),
        guard.action("/account/password", "account", "anyone", async (signed, form) => {
            const { account } = signed;
            const limit = ownPassword.take(account.id);
            if (!limit.allowed) {
                const minutes = Math.max(1, Math.ceil((limit.resetAt - Date.now()) / 60_000));
                return accountPage(signed, { status: 429, error: `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.` });
            }
            if (!await verifyPassword(form.get("current") ?? "", identity.getPasswordHash(account.id))) {
                log.warn("console password change refused", { login: account.login });
                return accountPage(signed, { status: 403, error: "The current password is wrong, so nothing was changed." });
            }
            const password = form.get("password") ?? "";
            const problem = passwordProblem(password);
            if (problem) {
                return accountPage(signed, { status: 400, error: `The new password ${problem}` });
            }
            ownPassword.reset(account.id);
            const now = Date.now();
            changePassword(services, account.id, await hashPassword(password), now);
            log.info("changed a password from the console", { login: account.login });
            return redirect("/account?done=changed", { "set-cookie": startBrowserSession(identity, account.id, now).setCookie });
        }),
        guard.action("/account/sign-out", "account", "anyone", (signed) => redirect("/sign-in", { "set-cookie": endBrowserSession(identity, signed.request) }))
    ];
}
