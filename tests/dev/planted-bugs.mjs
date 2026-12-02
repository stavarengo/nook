// Plants one bug at a time in the built dev-area output, runs the test file
// that should notice, and restores the file. Run from the package root after
// `pnpm build`: `node tests/dev/planted-bugs.mjs`. The last field of a mutant
// names a test file in tests/dev, or gives a path to one elsewhere.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const mutants = [
    ["mutation result sent before the writer's refresh", "dist/cli/dev/app-runtime.js",
        `try {\n                            await publishSocket(ws, subscription, invalidationPlan);\n                        }\n                        finally {\n                            sendJson(ws, { id: message.id, op: "mutation.result", ok: true, result });\n                        }`,
        `sendJson(ws, { id: message.id, op: "mutation.result", ok: true, result });\n                        await publishSocket(ws, subscription, invalidationPlan);`, "ws"],
    ["a build ignores shared source-scan errors", "dist/cli/build.js", "if (errors.length > 0) {", "if (false) {", "build"],
    ["a build writes the server bundle before the source scan", "dist/cli/build.js", "write: false,\n        sourcemap: \"inline\",", "write: true,\n        sourcemap: \"inline\",", "build"],
    ["unindexed database calls not reported as warnings", "dist/cli/build.js", "const warnings = mode === \"development\" ? forbiddenSourceDiagnostics(sourceFiles, { reportUnindexedCalls: true, serverInputs }) : [];", "const warnings = [];", "build"],
    ["server env values keep their quotes", "dist/cli/build.js", "env[key] = unquoteServerEnvValue(rawValue.trim());", "env[key] = rawValue.trim();", "build"],
    ["closing a socket leaves its action running", "dist/cli/dev/app-runtime.js", `controller.abort(new Error("Nook connection closed."));`, "void controller;", "action"],
    ["a finished action worker is not killed", "dist/cli/dev/runners.js", `child.once("exit", settle);\n            child.kill("SIGKILL");`, "settle();", "action"],
    ["action timeout dropped", "dist/cli/dev/app-runtime.js", "setTimeout(() => actionController.abort(new Error(`Action exceeded ${ACTION_TIMEOUT_MS}ms.`)), ACTION_TIMEOUT_MS)", "undefined", "action"],
    ["guest cookies passed to endpoints", "dist/cli/dev/app-runtime.js", `.filter((entry) => !/^(?:__(?:Host|Secure)-)?nook_guest_[a-f0-9]+$/.test(entry.trim().split("=", 1)[0]))`, "", "http"],
    ["endpoint Set-Cookie for a guest cookie kept", "dist/cli/dev/http-adapters.js", `if (lower === "set-cookie" && `, "if (false && ", "http"],
    ["inspection routes accept POST", "dist/cli/dev/app-runtime.js", `if (req.method !== "GET" && req.method !== "HEAD") {\n                    res.writeHead(405, { Allow: "GET" });`, `if (false) {\n                    res.writeHead(405, { Allow: "GET" });`, "http"],
    ["writable endpoints not counted as mutations", "dist/cli/dev/app-runtime.js", `if (!endpoint.readOnly) {\n                    usage.increment("mutations");`, `if (false) {\n                    usage.increment("mutations");`, "http"],
    ["shell title not escaped", "dist/cli/dev/shell.js", "return String(value).replace(", "return String(value); String(value).replace(", "http"],
    ["auth routes skip the origin check", "dist/cli/dev/app-runtime.js", `throw new LocalAuthError("Auth requests must come from the app's origin.", 403);`, "void 0;", "http"],
    ["guest upgrade skips the reference transfer", "dist/cli/dev/app-runtime.js", "const transfer = await session.transferUserReferences(tx, guestUserId, account.auth.userId, { deadlineAt });", "const transfer = { changedTables: [] };", "http"],
    ["failed rebuild leaves no server bundle for actions", "dist/cli/dev/server.js", "await writeFile(activeBuild.serverOut, activeBuild.serverBundle);", "void 0;", "lifecycle"],
    ["rebuild does not tell clients to refresh", "dist/cli/dev/server.js", "runtime.broadcastRefresh();", "void 0;", "lifecycle"],
    ["status line refreshes every second forever", "dist/cli/dev/status.js", "return elapsedSeconds < 30 ? 1_000 : 30_000;", "return 1_000;", "lifecycle"],
    ["revoked session not pushed to the socket", "dist/cli/dev/app-runtime.js", `sendJson(ws, { op: "auth.result", auth: subscription.auth });`, "void 0;", "ws"],
    ["a sign-in outage signs the socket out", "dist/cli/dev/app-runtime.js", `if (outcome.status === "verifier-unavailable") {\n                throw new LocalAuthError(VERIFIER_UNAVAILABLE, 503);`, `if (false) {\n                throw new LocalAuthError(VERIFIER_UNAVAILABLE, 503);`, "ws"],
    ["reads wait behind writes again", "dist/runtime.js", "return this.snapshot(() => this.session(queryName, this.schema, authorize)", "return this.serialized(() => this.session(queryName, this.schema, authorize)", "tests/database/runtime.test.ts"],
    ["a schema swap does not wait for running reads", "dist/runtime.js", "if (this.openReads > 0) {", "if (false) {", "tests/database/runtime.test.ts"],
    ["a guest uploads on the server", "dist/cli/dev/app-runtime.js", "requireSignedIn: options.allowGuestUploads !== true,", "requireSignedIn: false,", "tests/apps/sign-in.test.ts"],
    ["guest sessions started without limit", "dist/platform/apps/host.js", "admitGuestSession: (req) => this.guestSessions.take(this.clients.get(req) ?? \"\").allowed,", "admitGuestSession: () => true,", "tests/apps/sign-in.test.ts"],
    ["the page starts a guest session past the limit", "dist/cli/dev/app-runtime.js", "if (options.admitGuestSession?.(req) === false) {\n                return null;", "if (false) {\n                return null;", "tests/apps/sign-in.test.ts"],
    ["a fifth write on one connection runs", "dist/cli/dev/app-runtime.js", "if (isWrite && writesInFlight >= MAX_IN_FLIGHT_WRITES_PER_CONNECTION) {", "if (false) {", "action"],
    ["no server-wide cap on running actions", "dist/platform/apps/host.js", "actionSlots: this.actionSlots,", "actionSlots: undefined,", "tests/apps/serve.test.ts"],
    ["a finished action keeps its slot", "dist/cli/dev/app-runtime.js", "options.actionSlots?.release();", "void 0;", "tests/apps/serve.test.ts"],
    ["an action's result goes to a session revoked while it ran", "dist/cli/dev/app-runtime.js", "if (subscription.auth.userId !== actionUser) {", "if (false) {", "tests/apps/sign-in.test.ts"],
    ["a path that parses to two slashes names a host", "dist/cli/dev/app-runtime.js", "if (!target || target.pathname.startsWith(\"//\")) {", "if (!target) {", "http"],
    ["an absolute request target replaces the app's origin", "dist/cli/dev/app-runtime.js", "const target = req.url?.startsWith(\"/\") ?", "const target = req.url ?", "http"],
    ["an update runs its code before the app's checks", "dist/platform/apps/host.js", "const app = this.deployableApp(principal, appId);", "this.deps.artifacts.discard((await this.load(appId, this.checkedPayload(body).payload)).staged);\n            const app = this.deployableApp(principal, appId);", "tests/apps/deploy-checks.test.ts"],
    ["terminating an app leaves its tokens unrevoked", "dist/platform/apps/host.js", "platform.revokeAppCredentials(appId, Date.now());", "void 0;", "tests/apps/deploy-checks.test.ts"],
    ["a token for an archived app still authenticates", "dist/platform/credentials.js", "(credential.appId !== null && stores.platform.getApp(credential.appId)?.status !== \"active\")", "false", "tests/apps/deploy-checks.test.ts"],
    ["an archived app's token is refused without saying so", "dist/platform/credentials.js", "return app?.status === \"archived\"", "return false", "tests/apps/deploy-checks.test.ts"],
    ["start-up leaves a copied data directory world-readable", "dist/platform/serve.js", "tightenDataDir(paths.root);", "void 0;", "tests/apps/file-modes.test.ts"],
    ["a backup or restore copy keeps its source's mode", "dist/platform/backup.js", "chmodSync(target, 0o600);", "void 0;", "tests/apps/file-modes.test.ts"],
    ["a backup's database copies get SQLite's default mode", "dist/platform/backup.js", "closeSync(openSync(target, \"wx\", 0o600));", "void 0;", "tests/apps/file-modes.test.ts"],
    ["an existing backup directory stays open", "dist/platform/backup.js", "chmodSync(out, 0o700);", "void 0;", "tests/apps/file-modes.test.ts"],
    ["an existing data directory stays open", "dist/platform/data-dir.js", "chmodSync(dir, 0o700);", "void 0;", "tests/apps/file-modes.test.ts"],
    ["the lock file gets SQLite's default mode", "dist/platform/data-dir.js", "closeSync(openSync(paths.lock, \"a\", 0o600));", "void 0;", "tests/apps/file-modes.test.ts"],
    ["app databases get SQLite's default mode", "dist/database/sqlite-store.js", "closeSync(openSync(dbPath, \"a\", 0o600));", "void 0;", "tests/apps/file-modes.test.ts"],
    ["stored files get the default mode", "dist/disk-storage.js", "await open(tempPath, \"wx\", 0o600);", "await open(tempPath, \"wx\");", "tests/apps/file-modes.test.ts"],
    ["stored files' directories get the default mode", "dist/disk-storage.js", "await mkdir(dir, { recursive: true, mode: 0o700 });", "await mkdir(dir, { recursive: true });", "tests/apps/file-modes.test.ts"],
    ["a deploy update is read before its sender is checked", "dist/platform/apps/routes.js", "admit: (context) => admitDeploy(context, context.params.id), ", "", "tests/apps/request-bodies.test.ts"],
    ["a new deploy is read before its sender is checked", "dist/platform/apps/routes.js", "admit: (context) => admitDeploy(context, null), ", "", "tests/apps/request-bodies.test.ts"],
    ["the front reads a body before the route's admit", "dist/platform/http.js", "await compiled.route.admit?.(bare);", "void 0;", "tests/apps/request-bodies.test.ts"],
    ["a platform refusal leaves the connection open for the rest of the body", "dist/platform/http.js", "if (!req.complete && !res.headersSent) {\n                res.setHeader(\"connection\", \"close\");", "if (false) {\n                res.setHeader(\"connection\", \"close\");", "tests/apps/request-bodies.test.ts"],
    ["an upload is read before the uploader is checked", "dist/cli/dev/app-runtime.js", "ensureWriter(storageRequest);", "void 0;", "tests/apps/request-bodies.test.ts"],
    ["a body declared over the limit is read anyway", "dist/cli/dev/http-adapters.js", "if (Number(req.headers?.[\"content-length\"] ?? 0) > maxBytes) {", "if (false) {", "tests/apps/request-bodies.test.ts"],
    ["an app refusal leaves the connection open for the rest of the body", "dist/cli/dev/app-runtime.js", "res.setHeader(\"Connection\", \"close\");", "void 0;", "tests/apps/request-bodies.test.ts"],
    ["the browser opener takes any address", "dist/cli/browser.js", "if (!isBrowsableUrl(url)) {", "if (false) {", "tests/cli-base/credentials.test.ts"],
    ["auth login goes on with a sign-in address it would not open", "dist/cli/auth-command.js", "if (!isBrowsableUrl(session.verificationUrl)) {", "if (false) {", "tests/cli-base/credentials.test.ts"],
    ["no cap on sockets from one address", "dist/platform/apps/host.js", "|| fromAddress >= connectionsPerAddress) {", ") {", "tests/apps/connections.test.ts"],
    ["no cap on sockets on the server", "dist/platform/apps/host.js", "if (this.socketsOpen >= connections ||", "if (", "tests/apps/connections.test.ts"],
    ["a closed socket keeps its place", "dist/platform/apps/host.js", "this.socketsOpen -= 1;", "void 0;", "tests/apps/connections.test.ts"],
    ["no cap on queries per connection", "dist/cli/dev/app-runtime.js", "&& subscription.queries.size >= maxSubscriptions) {", "&& false) {", "tests/apps/connections.test.ts"],
    ["a query opened again counts as a new one", "dist/cli/dev/app-runtime.js", "if (!subscription.queries.has(subscriptionId) && subscription.queries.size", "if (subscription.queries.size", "tests/apps/connections.test.ts"],
    ["the server ignores NOOK_LIMIT_SUBSCRIPTIONS_PER_CONNECTION", "dist/platform/apps/host.js", "maxSubscriptionsPerConnection: config.limits.subscriptionsPerConnection", "maxSubscriptionsPerConnection: undefined", "tests/apps/connections.test.ts"],
    ["a backup copies files nook does not back up", "dist/platform/backup.js", "else if (!isDataFile(path))\n            continue;", "else if (false)\n            continue;", "tests/apps/backup.test.ts"],
    ["restore takes any path the manifest lists", "dist/platform/backup.js", " || !isDataFile(entry.path) ||", " ||", "tests/apps/backup.test.ts"],
    ["restore takes a path with a backslash", "dist/platform/backup.js", ")))) && !path.includes(\"\\\\\") &&", ")))) &&", "tests/apps/backup.test.ts"],
    ["restore takes a backup without platform.sqlite", "dist/platform/backup.js", "if (!paths.has(\"platform.sqlite\")) {", "if (false) {", "tests/apps/backup.test.ts"],
    ["upload accepts an unknown artifact field", "dist/artifact/validate.js", "const unknown = unknownArtifactField(artifact);", "const unknown = undefined;", "tests/server/artifact.test.ts"],
    ["restart accepts an unknown artifact field", "dist/platform/apps/artifacts.js", "const unknown = unknownArtifactField(artifact);", "const unknown = undefined;", "tests/apps/deploy-checks.test.ts"],
    ["a stored server file is run without checking its hash", "dist/platform/apps/artifacts.js", " || sha256(readFileSync(join(dir, SERVER_FILE))) !== artifact.server.source.bundleHash", "", "tests/apps/deploy-checks.test.ts"],
    ["the runtime accepts only a fixed provider list", "dist/cli/dev/app-runtime.js", "providers: options.providers,", "providers: [\"local\"],", "tests/apps/sign-in.test.ts"],
    ["inspection open without a credential", "dist/platform/apps/host.js", "inspection: (req) => this.inspectionAccess(appId, req),", "inspection: () => ({ allowed: true }),", "tests/apps/serve.test.ts"],
    ["an app-scoped token lists every app", "dist/platform/apps/routes.js", ".filter((app) => principal.appId === null || principal.appId === app.id)", ".filter(() => true)", "tests/apps/serve.test.ts"],
    ["an update without an env file drops the stored env", "dist/platform/apps/host.js", "const build = this.buildFrom(stored, module, serverEnv ?? previousEnv);", "const build = this.buildFrom(stored, module, serverEnv ?? {});", "tests/apps/serve.test.ts"],
    ["confirmed table deletions not passed to activation", "dist/platform/apps/host.js", "running.runtime.replaceBuild(build, deleteTables)", "running.runtime.replaceBuild(build)", "tests/apps/serve.test.ts"],
    ["a refused deploy leaves its intended version recorded", "dist/platform/apps/host.js", "platform.updateApp(app.id, { intendedVersion: null, intendedServerEnv: null });\n            if (error instanceof DestructiveSchemaChangeError) {", "void 0;\n            if (error instanceof DestructiveSchemaChangeError) {", "tests/apps/serve.test.ts"],
    ["browsers not told to refresh after a deploy", "dist/platform/apps/host.js", "loaded.runtime.broadcastRefresh();", "void 0;", "tests/apps/serve.test.ts"],
    ["an artifact never leaves staging", "dist/platform/apps/artifacts.js", "renameSync(staged.dir, target);", "void 0;", "tests/apps/serve.test.ts"],
    ["archive leaves open sockets running", "dist/platform/apps/host.js", "await running?.runtime.close();", "void 0;", "tests/apps/serve.test.ts"],
    ["stack traces sent to browsers", "dist/platform/apps/host.js", "exposeErrorDetail: false,", "exposeErrorDetail: true,", "tests/apps/serve.test.ts"],
    ["a guest chosen from the URL", "dist/platform/apps/host.js", "allowGuestOverride: false,", "allowGuestOverride: true,", "tests/apps/serve.test.ts"],
    ["the app origin taken from the Host header", "dist/platform/apps/host.js", "origin: (req) => this.origins.get(req) ?? this.originFor(app),", "origin: undefined,", "tests/apps/serve.test.ts"],
    ["no handler for a late rejection in app code", "dist/platform/apps/module.js", `process.on("unhandledRejection", onRejection);`, "void onRejection;", "tests/apps/serve.test.ts"],
    ["an alias host gets the app's own origin", "dist/platform/http.js", "origin: config.appUrlTemplate.originFor(slug)", "origin: config.appUrlTemplate.originFor(app.slug)", "tests/apps/serve.test.ts"],
    ["an app-scoped token creates another app", "dist/platform/apps/host.js", "if (principal.appId !== null) {\n                throw new HttpError(403, \"This credential is limited to one app and cannot create another.\");", "if (false) {\n                throw new HttpError(403, \"This credential is limited to one app and cannot create another.\");", "tests/apps/serve.test.ts"],
    ["start-up drops every interrupted deploy", "dist/platform/apps/host.js", "const loaded = await this.loadVersion(app, app.intendedVersion, env);", `const loaded = await Promise.reject(new Error("planted"));`, "tests/apps/crash.test.ts"],
    ["a backup copies a live database file instead of asking SQLite", "dist/platform/backup.js", "db.exec(`VACUUM INTO '${target.replaceAll(\"'\", \"''\")}'`);", "writeFileSync(target, readFileSync(source));", "tests/apps/backup.test.ts"],
    ["restore skips the checksums", "dist/platform/backup.js", "if (copied.bytes !== entry.bytes || copied.sha256 !== entry.sha256) {", "if (false) {", "tests/apps/backup.test.ts"],
    ["restore skips the integrity check", "dist/platform/backup.js", "if (problems.length !== 1 || problems[0] !== \"ok\") {", "if (false) {", "tests/apps/backup.test.ts"],
    ["restore reuses an existing lock file", "dist/platform/backup.js", 'openSync(paths.lock, "wx", 0o600)', 'openSync(paths.lock, "a", 0o600)', "tests/apps/backup.test.ts"],
    ["restore admits a non-empty directory", "dist/platform/backup.js", "|| readdirSync(root).length !== 0", "|| false", "tests/apps/backup.test.ts"],
    ["the watchdog never starts", "dist/platform/serve.js", "startWatchdog({ stallMs,", "void ({ stallMs,", "tests/apps/watchdog.test.ts"],
    ["the main thread writes no heartbeat", "dist/platform/watchdog.js", "setInterval(touch,", "setInterval(() => undefined,", "tests/apps/watchdog.test.ts"],
    ["a stuck mutation is reported under another name", "dist/cli/dev/runners.js", "`mutation ${name}`", "\"mutation\"", "tests/apps/watchdog.test.ts"],
    ["the stuck main thread is never told to exit", "dist/platform/watchdog-thread.js", "process.reallyExit(${exitCode})", "0", "tests/apps/watchdog.test.ts"],
    ["app log entries never reach the disk", "dist/platform/apps/host.js", "appLogs.append(app.id, entry);", "void 0;", "tests/apps/logs.test.ts"],
    ["the inspection log starts empty after a restart", "dist/platform/apps/host.js", "buffer.entries = recentAppLogs(appLogs.root, app.id, { limit: buffer.maxEntries });", "void 0;", "tests/apps/logs.test.ts"],
    ["an app's log grows without a size bound", "dist/platform/apps/logs.js", "index < sequences.length - this.bounds.segments ||", "false ||", "tests/apps/logs.test.ts"],
    ["old log segments are never dropped", "dist/platform/apps/logs.js", "|| statSync(path).mtimeMs < cutoff", "", "tests/apps/logs.test.ts"],
    ["the watchdog leaves no reason in the app's log", "dist/platform/apps/module.js", "appLogs.append(report.appId, {", "void (0, {", "tests/apps/watchdog.test.ts"],
    ["dependency warnings bypass the JSON log", "dist/platform/serve.js", "console.warn = (...args) =>", "const unused = (...args) =>", "tests/apps/logs.test.ts"],
    ["an uploaded SVG opens as a page on the server", "dist/storage.js", "active || !opensInert(contentType) ?", "active ?", "tests/apps/serve.test.ts"],
    ["an uploaded SVG opens as a page in nook dev", "dist/storage.js", "active || !opensInert(contentType) ?", "active ?", "http"],
    ["XML types open as pages", "dist/storage.js", "if (subtype.includes(\"xml\")) {", "if (false) {", "tests/server/storage.test.ts"],
    ["a type a browser sniffs opens as a page", "dist/storage.js", "return type === \"image\" ||", "return true || type === \"image\" ||", "tests/server/storage.test.ts"],
    ["check-proxy keeps only the last copy of a header a proxy sent twice", "dist/cli/check-proxy.js", "name in headers ? `${headers[name]}, ${value}` : value", "value", "tests/cli-base/check-proxy.test.ts"],
    ["check-proxy skips HTTP/2", "dist/cli/check-proxy.js", "if (socket.alpnProtocol === \"h2\") {", "if (false) {", "tests/cli-base/check-proxy.test.ts"],
    ["a damaged stored file answers retry later", "dist/storage.js", "if (error instanceof UnreadableObjectError) {", "if (false) {", "tests/apps/logs.test.ts"],
    ["purge deletes an app that is not terminated", "dist/platform/purge.js", "if (app.status !== \"terminated\") {", "if (false) {", "tests/apps/purge.test.ts"],
    ["purge runs while the terminated app's requests may still write", "dist/platform/purge.js", "if (waitMs > 0) {", "if (false) {", "tests/apps/purge.test.ts"],
    ["purge leaves the stored files", "dist/platform/purge.js", "await files.deletePrefix(prefix);", "void 0;", "tests/apps/purge.test.ts"],
    ["purge leaves the server environment", "dist/platform/purge.js", "database.platform.setAppServerEnv(app.id, {});", "void 0;", "tests/apps/purge.test.ts"],
    ["a terminated app's database stays open in the server", "dist/platform/apps/host.js", "await this.deps.store.release(appId);", "void 0;", "tests/apps/purge.test.ts"],
    ["a deploy stores its new environment before its version is active", "dist/platform/apps/host.js", "intendedServerEnv: serverEnv ?? null });", "intendedServerEnv: serverEnv ?? null, ...(serverEnv === undefined ? {} : { serverEnv }) });", "tests/apps/crash.test.ts"],
    ["start-up finishes a deploy with the environment it replaced", "dist/platform/apps/host.js", "const env = platform.getAppIntendedServerEnv(app.id) ?? platform.getAppServerEnv(app.id);", "const env = platform.getAppServerEnv(app.id);", "tests/apps/crash.test.ts"],
    ["start-up keeps an app whose first deploy was interrupted", "dist/platform/apps/host.js", "if (app.activeVersion === null) {\n                    // The client", "if (false) {\n                    // The client", "tests/apps/crash.test.ts"],
    ["a redeploy of the same code imports another copy", "dist/platform/apps/host.js", "this.modules.get(`${appId} ${staged.version}`) ?? ", "", "tests/apps/redeploy.test.ts"]
];

// A hang counts as caught: a test run that never finishes fails in CI too. The
// run gets its own process group, killed afterwards, so no forked action
// worker outlives it.
function failsOrHangs(testFile) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, ["--import", "./tests/helpers/guard.ts", "--test", testFile], { detached: true, stdio: "ignore" });
        const killGroup = () => { try { process.kill(-child.pid, "SIGKILL"); } catch {} };
        const timer = setTimeout(() => { killGroup(); }, 90_000);
        child.once("exit", (code, signal) => {
            clearTimeout(timer);
            killGroup();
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
        caught = await failsOrHangs(area.includes("/") ? area : `tests/dev/${area}.test.ts`);
    }
    finally {
        writeFileSync(file, original);
    }
    if (!caught) missed += 1;
    console.log(`${caught ? "caught" : "MISSED"}  ${name}  (${area.includes("/") ? area : `${area}.test.ts`})`);
}
console.log(`${selected.length - missed}/${selected.length} caught`);
process.exitCode = missed === 0 ? 0 : 1;
