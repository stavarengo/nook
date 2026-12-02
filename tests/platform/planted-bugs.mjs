// Plants one bug at a time in the built server module, runs the test file that should notice,
// and restores the file. Run from the package root after `pnpm build`: `node tests/platform/planted-bugs.mjs`.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const mutants = [
    ["the app registry accepts a different id prefix", "dist/platform/sqlite-stores.js", "/^app_[A-Za-z0-9_-]{16}$/", "/^[a-z]{3}_[A-Za-z0-9_-]{16}$/", "store"],
    ["first-owner settings left in the environment", "dist/platform/bootstrap.js", "delete env[name];", ";", "serve"],
    ["no data directory lock", "dist/platform/serve.js", "const lock = lockDataDir(paths);", "const lock = { release() {} };", "serve"],
    ["no snapshot before a migration", "dist/platform/sqlite.js", "if (version > 0) {", "if (false) {", "store"],
    ["a snapshot before a migration gets SQLite's default mode", "dist/platform/sqlite.js", "closeSync(openSync(snapshot, \"wx\", 0o600));", "void 0;", "store"],
    ["a newer file is migrated instead of refused", "dist/platform/sqlite.js", "if (version > latest) {", "if (false) {", "store"],
    ["a new signing key on every start", "dist/platform/secrets.js", "if (keys.length === 0) {", "if (true) {", "serve"],
    ["an unknown host gets the health answer", "dist/platform/http.js", ": errorBody(404, \"Not found.\");", ": health();", "serve"],
    ["a template that produces a platform origin is accepted", "dist/platform/config.js", "if (slug !== null) {", "if (false) {", "config"],
    ["a revoked credential still authenticates", "dist/platform/sqlite-stores.js", "WHERE secret_hash = ? AND revoked_at IS NULL AND", "WHERE secret_hash = ? AND", "store"],
    ["the rate limiter keeps every key", "dist/platform/rate-limit.js", "if (resetAt > now && this.windows.size < this.maxKeys)", "if (resetAt > now)", "store"],
    ["an app-scoped token manages every app", "dist/platform/credentials.js", "&& (principal.appId === null || principal.appId === app.id)", "", "store"],
    ["an authorization code can be used twice", "dist/platform/sqlite-stores.js", "WHERE code_hash = ? AND consumed_at IS NULL AND", "WHERE code_hash = ? AND", "store"],
    ["duplicate routes on one host accepted", "dist/platform/http.js", "if (previous) {", "if (false) {", "front"],
    ["a route takes a large body without checking its sender first", "dist/platform/http.js", "&& !route.admit) {", "&& false) {", "front"],
    ["a platform path that parses to two slashes is routed", "dist/platform/http.js", "const path = requestUrl && !requestUrl.pathname.startsWith(\"//\") ? requestUrl.pathname : \"\";", "const path = requestUrl ? requestUrl.pathname : \"\";", "front"],
    ["the proxy check answers on an app host with the platform's headers", "dist/platform/http.js", "proxyCheck(Boolean(platformRoutes))", "proxyCheck(true)", "front"],
    ["platform security headers missing", "dist/platform/http.js", "\"x-frame-options\": \"DENY\"", "\"x-unused\": \"x\"", "front"],
    ["error detail sent to the client", "dist/platform/http.js", "errorBody(500, \"Internal server error.\", { requestId })", "errorBody(500, String(error), { requestId })", "front"],
    ["Set-Cookie headers joined into one", "dist/platform/http.js", "headers[\"set-cookie\"] = cookies;", "headers[\"set-cookie\"] = cookies.join(\", \");", "front"],
    ["stop does not wait for requests in flight", "dist/platform/serve.js", "await front.drain(options.stopGraceMs ?? STOP_GRACE_MS);", "void 0;", "front"],
    ["same-origin check ignores Origin", "dist/platform/cookies.js", "return requestOrigin === origin;", "return true;", "front"],
    ["stop waits forever for an upgraded socket", "dist/platform/serve.js", "if (!await settlesWithin(runAll(moduleCleanups).then(() => closed), STOP_CLOSE_MS)) {", "if (await runAll(moduleCleanups).then(() => closed)) {", "front"],
    ["a duplicated session cookie is read", "dist/platform/cookies.js", "return values.length === 1 && values[0]", "return values.length >= 1 && values[0]", "front"],
    ["a revoked browser session still reads", "dist/platform/browser-session.js", "identity.revokeBrowserSession(current.session.id, now);", "void 0;", "front"],
    ["a revoked sign-in session passes the session check", "dist/platform/accounts/tokens.js", "if (session.revokedAt !== null) {", "if (false) {", "accounts"],
    ["the session check accepts a token with a forged signature", "dist/platform/accounts/tokens.js", "return key && verify(", "return key && true || verify(", "accounts"],
    ["one subject for every app origin", "dist/platform/accounts/tokens.js", "`${accountId}\\n${origin}`", "accountId", "accounts"],
    ["a replayed refresh token leaves the session alive", "dist/platform/accounts/sign-in.js", "identity.revokeSignInSession(session.id, now);", "void 0;", "accounts"],
    ["a refresh hands back the same refresh token", "dist/platform/accounts/sign-in.js", "return tokenResponse(account, session, next, origin);", "return tokenResponse(account, session, presented, origin);", "accounts-browser"],
    ["/authorize redirects to any origin", "dist/platform/accounts/sign-in.js", "return slug !== null && app?.status === \"active\" && template.originFor(slug) === url.origin ? url.origin : null;", "return url.origin;", "accounts"],
    ["an alias hostname cannot sign people in", "dist/platform/accounts/sign-in.js", "template.originFor(slug) === url.origin", "template.originFor(app.slug) === url.origin", "accounts"],
    ["an archived app still signs people in", "dist/platform/accounts/sign-in.js", "app?.status === \"active\" && template", "app && template", "accounts"],
    ["a client id that does not match the redirect address", "dist/platform/accounts/sign-in.js", "return origin && clientId === `origin:${origin}` ? { clientId, origin, redirectUri } : null;", "return origin ? { clientId, origin, redirectUri } : null;", "accounts"],
    ["the PKCE verifier is not checked", "dist/platform/accounts/sign-in.js", "s256(verifier) !== record.codeChallenge", "false", "accounts"],
    ["/token answers a request from another origin", "dist/platform/accounts/sign-in.js", "|| (requestOrigin !== null && requestOrigin !== origin))", ")", "accounts"],
    ["loopback clients sign in without NOOK_ALLOW_LOOPBACK_CLIENTS", "dist/platform/accounts/sign-in.js", "return services.config.allowLoopbackClients ? url.origin : null;", "return url.origin;", "accounts"],
    ["sign-in limits keyed by the login alone", "dist/platform/accounts/sign-in.js", "const loginKey = `${clientAddress} ${login}`;", "const loginKey = login;", "accounts"],
    ["CLI sign-ins limited only for everyone at once", "dist/platform/accounts/control.js", "firstRefusal(() => cliSignInsFromAddress.take(clientAddress), ", "firstRefusal(", "accounts"],
    ["X-Forwarded-For read without NOOK_TRUSTED_PROXY", "dist/platform/http.js", "const forwarded = trustedProxy ?", "const forwarded = true ?", "accounts"],
    ["the first X-Forwarded-For entry names the client", "dist/platform/http.js", ".split(\",\").at(-1)", ".split(\",\").at(0)", "accounts"],
    ["password hashing runs without a cap", "dist/platform/passwords.js", "if (derivations < MAX_DERIVATIONS) {", "if (true) {", "passwords"],
    ["passwords hashed at the old cost", "dist/platform/passwords.js", "const COST = { N: 2 ** 15, r: 8, p: 3 };", "const COST = { N: 2 ** 15, r: 8, p: 1 };", "passwords"],
    ["a hash is checked with today's cost instead of its own", "dist/platform/passwords.js", "Buffer.from(parts[4], \"base64url\"), { N, r, p }", "Buffer.from(parts[4], \"base64url\"), COST", "passwords"],
    ["expired sign-in records are never deleted", "dist/platform/sqlite-stores.js", "DELETE FROM ${table} WHERE expires_at <= ?", "DELETE FROM ${table} WHERE expires_at <= ? AND 0", "store"],
    ["expired CLI sign-ins are never deleted", "dist/platform/sqlite-stores.js", "DELETE FROM cli_sign_ins WHERE expires_at <= ?", "DELETE FROM cli_sign_ins WHERE expires_at <= ? AND 0", "store"],
    ["expired records are deleted only at start-up", "dist/platform/accounts/index.js", "const timer = setInterval(prune, PRUNE_EVERY_MS);", "const timer = setInterval(() => undefined, PRUNE_EVERY_MS);", "accounts"],
    ["CORS granted to any origin", "dist/platform/accounts/sign-in.js", "return origin && allowedClientOrigin(services, origin) === origin ?", "return origin ?", "accounts"],
    ["the sign-in endpoints grant no CORS, so the client cannot tell rejected from unavailable", "dist/platform/accounts/sign-in.js", "{ \"access-control-allow-origin\": origin, vary: \"origin\" } : { vary: \"origin\" }", "{ vary: \"origin\" } : { vary: \"origin\" }", "accounts-browser"],
    ["errors the front answers drop the route's CORS", "dist/platform/http.js", "applyHeaders(cors(req.headers.origin ?? null));", "void 0;", "front"],
    ["a cross-origin post signs a person in", "dist/platform/accounts/sign-in.js", "if (!isSameOriginRequest(request, origin)) {", "if (false) {", "accounts"],
    ["sign-in returns to another site", "dist/platform/accounts/sign-in.js", "return url && url.origin === origin && url.pathname.startsWith(\"/\")", "return value || url && url.origin === origin && url.pathname.startsWith(\"/\")", "accounts"],
    ["a return address whose dot segments collapse to another host is kept", "dist/platform/accounts/sign-in.js", "&& !url.pathname.startsWith(\"//\") && !/", "&& !/", "accounts"],
    ["password sign-in is not rate-limited", "dist/platform/accounts/sign-in.js", "new RateLimiter({ limit: 10, windowMs: SIGN_IN_WINDOW_MS })", "new RateLimiter({ limit: 1000, windowMs: SIGN_IN_WINDOW_MS })", "accounts"],
    ["the sign-in form may post only to itself, so the redirect to the app is blocked", "dist/platform/console/shell.js", "`form-action ${[\"'self'\", ...formTargets].join(\" \")}`", "\"form-action 'self'\"", "accounts"],
    ["sign-in pages keep no-referrer, so a browser posts their forms with Origin: null", "dist/platform/console/shell.js", "\"referrer-policy\": \"same-origin\",", "", "accounts-browser"],
    ["a member uses the control API", "dist/platform/accounts/control.js", "if (principal.role !== \"owner\") {", "if (false) {", "accounts"],
    ["an app-scoped token manages tokens", "dist/platform/accounts/control.js", "if (principal.appId !== null) {", "if (false) {", "accounts"],
    ["a member approves a CLI sign-in", "dist/platform/accounts/control.js", "terminal again.\", 401, look);\n                }\n                if (current.account.role !== \"owner\") {", "terminal again.\", 401, look);\n                }\n                if (false) {", "accounts"],
    ["the CLI approval link carries the code", "dist/platform/accounts/control.js", "verificationUrl: `${services.config.origins.signIn}${CLI_APPROVAL_PATH}`,", "verificationUrl: `${services.config.origins.signIn}${CLI_APPROVAL_PATH}?code=${userCode}`,", "accounts"],
    ["a cross-origin post approves a CLI sign-in", "dist/platform/accounts/control.js", "if (!isSameOriginRequest(request, origin)) {", "if (false) {", "accounts"],
    ["a password reset leaves app sessions alive", "dist/platform/sqlite-stores.js", "this.db.prepare(\"UPDATE sign_in_sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL\").run(now, accountId);", "void 0;", "accounts-browser"],
    ["a password reset leaves authorization codes usable", "dist/platform/sqlite-stores.js", "this.db.prepare(\"UPDATE authorization_codes SET consumed_at = ? WHERE account_id = ? AND consumed_at IS NULL\").run(now, accountId);", "void 0;", "accounts"],
    ["a password reset leaves CLI session tokens valid", "dist/platform/sqlite-stores.js", "AND kind = 'session' AND revoked_at IS NULL", "AND kind = 'none' AND revoked_at IS NULL", "accounts"],
    ["a password reset leaves approved CLI sign-ins to collect", "dist/platform/sqlite-stores.js", "OR (status = 'approved' AND account_id = ?)", "OR (status = 'none' AND account_id = ?)", "accounts"],
    ["a password reset leaves pending CLI sign-ins to approve", "dist/platform/sqlite-stores.js", "(status = 'pending' OR", "(status = 'none' OR", "accounts"],
    ["auth logout leaves the token valid on the server", "dist/cli/auth-command.js", "const saved = savedSignInToken(api);", "const saved = \"\";", "accounts-cli"],
    ["a member opens the owner's console pages", "dist/platform/console/guard.js", "if (access === \"owner\" && current.account.role !== \"owner\") {\n                    return ownerOnly(current.account);\n                }\n                return answer(", "return answer(", "console"],
    ["a member sends the owner's console actions", "dist/platform/console/guard.js", "if (access === \"owner\" && current.account.role !== \"owner\") {\n                    return ownerOnly(current.account);\n                }\n                const form", "const form", "console"],
    ["a member lands on the apps list", "dist/platform/console/apps.js", "if (signed.account.role !== \"owner\") {", "if (false) {", "console"],
    ["a cross-origin post reaches a console action", "dist/platform/console/guard.js", "if (!isSameOriginRequest(context.request, context.origin)) {", "if (false) {", "console"],
    ["a console page opens for a request another site caused", "dist/platform/console/guard.js", "if (site !== \"none\" && !isSameOriginRequest(context.request, context.origin)) {", "if (false) {", "console"],
    ["a console page opens for a request that does not say where it came from", "dist/platform/console/guard.js", "if (site !== \"none\" && !isSameOriginRequest(", "if (site !== null && site !== \"none\" && !isSameOriginRequest(", "console"],
    ["one owner reads and archives another owner's app", "dist/platform/console/guard.js", "if (!app || app.ownerId !== account.id) {", "if (!app) {", "console"],
    ["one owner revokes another owner's token", "dist/platform/console/access.js", "platform.revokeCredential(signed.params.id, signed.now, signed.account.id)", "platform.revokeCredential(signed.params.id, signed.now)", "console"],
    ["the console lists every owner's tokens", "dist/platform/console/access.js", "platform.listCredentials(account.id)", "platform.listCredentials()", "console"],
    ["the console lists every owner's apps", "dist/platform/console/apps.js", "const apps = platform.listApps(signed.account.id);", "const apps = platform.listApps();", "console"],
    ["environment values shown instead of names", "dist/platform/console/apps.js", "Object.keys(platform.getAppServerEnv(app.id))", "Object.values(platform.getAppServerEnv(app.id))", "console"],
    ["page text is not escaped", "dist/platform/accounts/html.js", ".replace(/[&<>\"']/g, (character) => `&#${character.charCodeAt(0)};`)", "", "console"],
    ["a stored value is shown at any length", "dist/platform/console/format.js", "return value.length > max ?", "return false ?", "console"],
    ["the console policy allows inline script", "dist/platform/console/shell.js", "`script-src ${script ? assets : \"'none'\"}`", "`script-src ${script ? assets : \"'none'\"} 'unsafe-inline'`", "console"],
    ["console pages keep no-referrer, so a browser posts their forms with Origin: null", "dist/platform/console/shell.js", "\"referrer-policy\": \"same-origin\",", "", "console"],
    ["a table is read whole instead of a page at a time", "dist/platform/apps/reader.js", "limit: ROWS_PER_PAGE,", "limit: 1000,", "console"],
    ["archive from the console leaves open pages connected", "dist/platform/console/apps.js", "await services.setAppStatus(signed.account, app.id, action);", "services.platform.updateApp(app.id, { status: action === \"archive\" ? \"archived\" : \"active\" });", "console"],
    ["a member added from the console is an owner", "dist/platform/console/people.js", "role: \"member\", email", "role: \"owner\", email", "console"],
    ["an owner resets another owner's password", "dist/platform/console/people.js", "if (person.id === signed.account.id || person.role === \"owner\") {", "if (false) {", "console"],
    ["a password reset leaves the member signed in", "dist/platform/console/people.js", "changePassword(services, person.id, await hashPassword(form.get(\"password\") ?? \"\"), Date.now());", "identity.setPasswordHash(person.id, await hashPassword(form.get(\"password\") ?? \"\"));", "console"],
    ["a password changes without the current one", "dist/platform/console/people.js", "if (!await verifyPassword(form.get(\"current\") ?? \"\", identity.getPasswordHash(account.id))) {", "if (false) {", "console"],
    ["a console password change ends less than the admin command", "dist/platform/console/people.js", "changePassword(services, account.id, await hashPassword(password), now);", "identity.setPasswordHash(account.id, await hashPassword(password));", "console"],
    ["a password change leaves other browsers signed in", "dist/platform/credentials.js", "stores.identity.revokeAccountSessions(accountId, now);", "void 0;", "console"],
    ["a password change leaves CLI access alive", "dist/platform/credentials.js", "stores.platform.endCliAccess(accountId, now);", "void 0;", "console"],
    ["a password change names no remaining token", "dist/platform/console/people.js", "${kept.length > 0 ?", "${false ?", "console"],
    ["sign-out from the console keeps the session", "dist/platform/console/people.js", "redirect(\"/sign-in\", { \"set-cookie\": endBrowserSession(identity, signed.request) })", "redirect(\"/sign-in\")", "console"],
    ["a revoked token stays listed and working", "dist/platform/console/access.js", "if (!platform.revokeCredential(", "if (false && !platform.revokeCredential(", "console"],
    ["a HEAD request uses up a new token", "dist/platform/console/access.js", "(signed) => signed.request.method === \"GET\"", "(signed) => true", "console"]
];

function fails(testFile) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, ["--import", "./tests/helpers/guard.ts", "--test", testFile], { stdio: "ignore" });
        const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
        child.once("exit", (code, signal) => {
            clearTimeout(timer);
            resolve(code !== 0 || signal !== null);
        });
    });
}

// An argument keeps only the mutants whose name contains it.
const selected = mutants.filter(([name]) => name.includes(process.argv[2] ?? ""));
let missed = 0;
for (const [name, file, from, to, area] of selected) {
    const original = readFileSync(file, "utf8");
    if (original.split(from).length !== 2) throw new Error(`${name}: pattern must match once in ${file}`);
    writeFileSync(file, original.replace(from, to));
    let caught;
    try {
        caught = await fails(`tests/platform/${area}.test.ts`);
    }
    finally {
        writeFileSync(file, original);
    }
    if (!caught) missed += 1;
    console.log(`${caught ? "caught" : "MISSED"}  ${name}  (${area}.test.ts)`);
}
console.log(`${selected.length - missed}/${selected.length} caught`);
process.exitCode = missed === 0 ? 0 : 1;
