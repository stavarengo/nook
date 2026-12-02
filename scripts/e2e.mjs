#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CookieJar, createProxyClient, parseHtmlForm } from "./e2e-http.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const COMPOSE_FILES = [
    resolve(REPO_ROOT, "deploy/compose.yml"),
    resolve(REPO_ROOT, "deploy/compose.local.yml")
];
const REWRITING_PROXY_FILE = resolve(REPO_ROOT, "scripts/e2e-rewriting-proxy.yml");

class NotBuiltError extends Error {
    constructor(message) {
        super(message);
        this.name = "NotBuiltError";
    }
}

function usage() {
    console.log(`Usage: node scripts/e2e.mjs [--env-file <path>] [--keep] [--project <name>]

Drives the full self-hosted Nook stack (Docker + Traefik over TLS) end to end.

Options:
  --env-file <path>  Path to untracked local env file (default: NOOK_E2E_ENV_FILE or tmp/e2e.env)
  --keep             Leave the stack and volume running at the end for manual inspection
  --project <name>   Compose project prefix (default: COMPOSE_PROJECT_NAME from env file or nook-e2e)
  --help             Show this help`);
}

function parseCliArgs(argv) {
    const options = {
        envFile: process.env.NOOK_E2E_ENV_FILE || "tmp/e2e.env",
        keep: false,
        project: null
    };
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === "--help" || arg === "-h") {
            usage();
            process.exit(0);
        }
        if (arg === "--keep") {
            options.keep = true;
            continue;
        }
        if (arg === "--env-file") {
            const value = argv[(index += 1)];
            if (!value) throw new Error("--env-file requires a path.");
            options.envFile = value;
            continue;
        }
        if (arg.startsWith("--env-file=")) {
            options.envFile = arg.slice("--env-file=".length);
            continue;
        }
        if (arg === "--project") {
            const value = argv[(index += 1)];
            if (!value) throw new Error("--project requires a name.");
            options.project = value;
            continue;
        }
        if (arg.startsWith("--project=")) {
            options.project = arg.slice("--project=".length);
            continue;
        }
        throw new Error(`Unknown option: ${arg}`);
    }
    return options;
}

function parseEnvFile(filePath) {
    const values = {};
    for (const rawLine of readFileSync(filePath, "utf8").split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) {
            continue;
        }
        const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
        if (!match) {
            continue;
        }
        let value = match[2].trim();
        if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
        }
        values[match[1]] = value;
    }
    return values;
}

function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function deriveAppHostRegex(template) {
    const marker = "nookappslot0";
    const parsed = new URL(template.replace("{app}", marker));
    const [prefix, suffix] = parsed.host.split(marker);
    return `^${escapeRegExp(prefix)}[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?${escapeRegExp(suffix)}$`;
}

function loadConfig(cliOptions) {
    const envFilePath = resolve(REPO_ROOT, cliOptions.envFile);
    if (!existsSync(envFilePath)) {
        throw new Error(`Missing env file at ${envFilePath}. Copy deploy/.env.local.example to ${cliOptions.envFile}, fill in your local TLS cert paths and hostnames, and run again.`);
    }
    const fileEnv = parseEnvFile(envFilePath);
    const get = (key, fallback) => process.env[key] ?? fileEnv[key] ?? fallback;
    const required = [
        "NOOK_PUBLIC_URL",
        "NOOK_APP_URL_TEMPLATE",
        "NOOK_OWNER_LOGIN",
        "NOOK_OWNER_PASSWORD_SECRET",
        "NOOK_TLS_CERT_FILE",
        "NOOK_TLS_KEY_FILE",
        "NOOK_TLS_CA_FILE"
    ];
    for (const key of required) {
        if (!get(key)) {
            throw new Error(`${key} must be set in ${envFilePath}.`);
        }
    }
    const publicUrl = new URL(get("NOOK_PUBLIC_URL")).origin;
    const signInUrl = new URL(get("NOOK_SIGN_IN_URL", publicUrl)).origin;
    const appUrlTemplate = get("NOOK_APP_URL_TEMPLATE");
    const platformHost = get("NOOK_PLATFORM_HOST", new URL(publicUrl).host);
    const appHostRegex = get("NOOK_APP_HOST_REGEX", deriveAppHostRegex(appUrlTemplate));
    const project = cliOptions.project || get("COMPOSE_PROJECT_NAME", "nook-e2e");
    const bindAddr = get("NOOK_BIND_ADDR", "127.0.0.1");
    const httpPort = Number(get("NOOK_HTTP_PORT", "80"));
    const httpsPort = Number(get("NOOK_HTTPS_PORT", "443"));
    const image = get("NOOK_IMAGE", `${project}-server:local`);
    const caFile = get("NOOK_TLS_CA_FILE");
    for (const [name, path] of [["NOOK_TLS_CERT_FILE", get("NOOK_TLS_CERT_FILE")], ["NOOK_TLS_KEY_FILE", get("NOOK_TLS_KEY_FILE")], ["NOOK_TLS_CA_FILE", caFile]]) {
        if (!existsSync(path)) {
            throw new Error(`${name} points to a missing file: ${path}`);
        }
    }
    const composeEnv = {
        ...fileEnv,
        ...process.env,
        COMPOSE_PROJECT_NAME: project,
        NOOK_IMAGE: image,
        NOOK_PLATFORM_HOST: platformHost,
        NOOK_APP_HOST_REGEX: appHostRegex,
        NOOK_OWNER_PASSWORD_FILE: get("NOOK_OWNER_PASSWORD_FILE", "/run/secrets/nook_owner_password"),
        NOOK_BIND_ADDR: bindAddr,
        NOOK_HTTP_PORT: String(httpPort),
        NOOK_HTTPS_PORT: String(httpsPort)
    };
    return {
        envFilePath,
        project,
        image,
        publicUrl,
        signInUrl,
        appUrlTemplate,
        platformHost,
        appHostRegex,
        ownerLogin: get("NOOK_OWNER_LOGIN"),
        ownerPassword: get("NOOK_OWNER_PASSWORD_SECRET"),
        caFile,
        caPem: readFileSync(caFile, "utf8"),
        bindAddr,
        httpPort,
        httpsPort,
        keep: cliOptions.keep,
        composeEnv,
        proxyNetwork: `${project}_proxy`
    };
}

function runCommand(command, args, { env = process.env, input, allowFailure = false } = {}) {
    const result = spawnSync(command, args, {
        cwd: REPO_ROOT,
        env,
        input,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024
    });
    if (result.error) {
        throw result.error;
    }
    const status = result.status ?? 1;
    if (status !== 0 && !allowFailure) {
        const detail = [result.stderr, result.stdout].filter(Boolean).join("\n").trim();
        throw new Error(`${command} ${args.join(" ")} exited with ${status}${detail ? `:\n${detail}` : ""}`);
    }
    return { status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function dockerCompose(config, args, { extraFiles = [], ...options } = {}) {
    return runCommand(
        "docker",
        [
            "compose",
            "-p", config.project,
            "--env-file", config.envFilePath,
            ...[...COMPOSE_FILES, ...extraFiles].flatMap((file) => ["-f", file]),
            ...args
        ],
        { env: config.composeEnv, ...options }
    );
}

function serviceContainerId(config, service) {
    const { stdout } = dockerCompose(config, ["ps", "-q", service]);
    const id = stdout.trim().split(/\r?\n/)[0];
    if (!id) {
        throw new Error(`No container found for service ${service} in project ${config.project}.`);
    }
    return id;
}

function traefikIp(config) {
    const id = serviceContainerId(config, "traefik");
    const { stdout } = runCommand("docker", [
        "inspect",
        "--format",
        `{{(index .NetworkSettings.Networks "${config.proxyNetwork}").IPAddress}}`,
        id
    ]);
    const ip = stdout.trim();
    if (!ip) {
        throw new Error(`Could not determine Traefik IP on network ${config.proxyNetwork}.`);
    }
    return ip;
}

function runInCliContainer(config, { extraHosts = [], env = {}, shellCommand }) {
    const name = `${config.project}-cli-${randomBytes(4).toString("hex")}`;
    const proxyIp = traefikIp(config);
    const hosts = [...new Set([config.platformHost, ...extraHosts])];
    const createArgs = [
        "create",
        "--name", name,
        "--network", config.proxyNetwork,
        "--workdir", "/tmp",
        "-e", "HOME=/tmp/cli-home",
        "-e", "NODE_EXTRA_CA_CERTS=/tmp/ca.crt"
    ];
    for (const host of hosts) {
        createArgs.push("--add-host", `${host}:${proxyIp}`);
    }
    for (const [key, value] of Object.entries(env)) {
        createArgs.push("-e", `${key}=${value}`);
    }
    createArgs.push(config.image, "sh", "-c", shellCommand);

    runCommand("docker", createArgs);
    try {
        runCommand("docker", ["cp", config.caFile, `${name}:/tmp/ca.crt`]);
        return runCommand("docker", ["start", "-a", name], { allowFailure: true });
    }
    finally {
        runCommand("docker", ["rm", "-fv", name], { allowFailure: true });
    }
}

async function sleep(ms) {
    await new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollUntil(fn, { timeoutMs = 30_000, intervalMs = 500, label }) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
        try {
            return await fn();
        }
        catch (error) {
            lastError = error;
            await sleep(intervalMs);
        }
    }
    throw new Error(`Timed out waiting for ${label}: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

/** Throws unless nook itself produced `res`: Traefik answers with its own 404 while it has no route to the container. */
function assertFromNook(res, what) {
    if (!res.headers["x-request-id"]) {
        throw new Error(`${what} returned HTTP ${res.status} from the proxy, not from nook: ${res.text.slice(0, 120)}`);
    }
}

/**
 * Waits until the server container passed a health check since its latest start and Traefik routes both the platform
 * host and an app host to it. Traefik drops a container's routes while its health is "starting", which follows every
 * restart, and the status alone can still show the previous run's value right after a crash.
 */
async function waitForServerReady(config, http) {
    const nookId = serviceContainerId(config, "nook");
    await pollUntil(async () => {
        const state = JSON.parse(runCommand("docker", ["inspect", "--format", "{{json .State}}", nookId]).stdout);
        const last = state.Health?.Log?.at(-1);
        if (!state.Running || !last || last.ExitCode !== 0 || Date.parse(last.Start) <= Date.parse(state.StartedAt)) {
            throw new Error(`no passing health check since the container started (health ${state.Health?.Status ?? "unknown"})`);
        }
    }, { timeoutMs: 60_000, intervalMs: 500, label: "Docker container HEALTHCHECK" });
    await pollUntil(async () => {
        const res = await http.request(`${config.publicUrl}/healthz`, { timeoutMs: 4000 });
        assertFromNook(res, "GET /healthz");
        if (res.status !== 200 || res.json()?.status !== "ok") {
            throw new Error(`GET /healthz returned HTTP ${res.status}: ${res.text}`);
        }
        assertFromNook(await http.request(`${appUrlForSlug(config, "e2e-missing-probe")}/`, { timeoutMs: 4000 }), "App host probe");
    }, { timeoutMs: 30_000, intervalMs: 500, label: `${config.publicUrl} and an app host routed to nook over TLS` });
}

function appUrlForSlug(config, slug) {
    return config.appUrlTemplate.replace("{app}", slug);
}

function assertAppUrlMatchesTemplate(config, candidateUrl) {
    const parsed = new URL(candidateUrl);
    if (parsed.protocol !== "https:" || parsed.pathname !== "/") {
        throw new Error(`Expected bare https:// app URL, got ${candidateUrl}`);
    }
    const regex = new RegExp(config.appHostRegex, "i");
    if (!regex.test(parsed.host)) {
        throw new Error(`App host ${parsed.host} does not match ${config.appHostRegex}`);
    }
}

async function readTodosAsGuest(http, appUrl, guestCookie) {
    const wsUrl = `${appUrl.replace(/^https:/, "wss:")}/__nook/ws`;
    const socket = await http.openWebSocket(wsUrl, {
        headers: {
            Origin: appUrl,
            "Sec-Fetch-Site": "same-origin",
            Cookie: guestCookie
        }
    });
    try {
        const authFrame = await socket.waitFor((msg) => msg.op === "auth.result", "initial auth.result");
        if (!authFrame.auth?.isGuest) {
            throw new Error(`Expected guest auth.result, got ${JSON.stringify(authFrame)}`);
        }
        socket.send({ id: 1, op: "query.subscribe", name: "todos", args: [] });
        const result = await socket.waitFor((msg) => msg.op === "query.result" && msg.id === 1, "todos query.result");
        if (!result.ok || !Array.isArray(result.data)) {
            throw new Error(`Unexpected todos query.result: ${JSON.stringify(result)}`);
        }
        return result.data;
    }
    finally {
        await socket.close();
    }
}

function base64Url(buffer) {
    return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fillAndEncodeForm(form, credentials) {
    const params = new URLSearchParams();
    let filledLogin = false;
    let filledPassword = false;
    for (const input of form.inputs) {
        if (input.type === "hidden") {
            params.append(input.name, input.value);
        }
        else if (input.type === "password") {
            params.append(input.name, credentials.password);
            filledPassword = true;
        }
        else if (["text", "email"].includes(input.type) && !filledLogin) {
            params.append(input.name, credentials.login);
            filledLogin = true;
        }
        else if (input.type === "submit") {
            params.append(input.name, input.value);
        }
    }
    if (form.buttons.length > 0 && !filledPassword) {
        params.append(form.buttons[0].name, form.buttons[0].value);
    }
    return { params, filledLogin, filledPassword };
}

async function runBrowserSignIn(config, http, appUrl, credentials) {
    const jar = new CookieJar();
    const verifier = base64Url(randomBytes(48));
    const state = base64Url(randomBytes(24));
    const challenge = base64Url(createHash("sha256").update(verifier).digest());
    const redirectUri = `${appUrl}/auth/callback`;
    const clientId = `origin:${appUrl}`;

    const authorizeUrl = new URL("/authorize", config.signInUrl);
    authorizeUrl.searchParams.set("client_id", clientId);
    authorizeUrl.searchParams.set("redirect_uri", redirectUri);
    authorizeUrl.searchParams.set("state", state);
    authorizeUrl.searchParams.set("code_challenge", challenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
    authorizeUrl.searchParams.set("pii", "true");

    const navigate = (url, site) => {
        const cookie = jar.headerFor(url);
        return http.request(url, {
            headers: {
                Accept: "text/html",
                "Sec-Fetch-Site": site,
                "Sec-Fetch-Mode": "navigate",
                "Sec-Fetch-Dest": "document",
                ...(cookie ? { Cookie: cookie } : {})
            }
        });
    };
    /** The absolute target of a 303 from nook, after storing its cookies. */
    const redirectFrom = (res, url, what) => {
        assertFromNook(res, what);
        if (res.status !== 303 || !res.headers.location) {
            throw new Error(`${what} returned HTTP ${res.status} instead of a 303 redirect: ${res.text.slice(0, 200)}`);
        }
        jar.storeFrom(url, res.setCookies);
        return new URL(res.headers.location, url).toString();
    };

    // 1. The app sends the browser to /authorize; with no sign-in session it goes on to the sign-in form.
    const authorizeHref = authorizeUrl.toString();
    const signInPageUrl = redirectFrom(await navigate(authorizeHref, "cross-site"), authorizeHref, "GET /authorize without a session");
    if (!signInPageUrl.startsWith(`${config.signInUrl}/sign-in?`)) {
        throw new Error(`GET /authorize without a session redirected to ${signInPageUrl} instead of the sign-in form`);
    }

    // 2. The sign-in form, which must carry the authorization request through as its return target.
    const formPage = await navigate(signInPageUrl, "same-origin");
    assertFromNook(formPage, "GET /sign-in");
    if (formPage.status !== 200) {
        throw new Error(`GET /sign-in returned HTTP ${formPage.status}: ${formPage.text.slice(0, 200)}`);
    }
    const form = parseHtmlForm(formPage.text, signInPageUrl);
    const returnField = form?.inputs.find((input) => input.name === "return");
    if (!form || form.method !== "POST" || returnField?.value !== `${authorizeUrl.pathname}${authorizeUrl.search}`) {
        throw new Error(`The sign-in form does not post the authorization request back (return=${returnField?.value ?? "missing"})`);
    }

    // 3. Submit the owner's credentials; a sign-in cookie comes back with a redirect to the same /authorize request.
    const { params, filledLogin, filledPassword } = fillAndEncodeForm(form, credentials);
    if (!filledLogin || !filledPassword) {
        throw new Error("The sign-in form has no login or password field");
    }
    const submitted = await http.request(form.action, {
        method: "POST",
        headers: {
            Accept: "text/html",
            Origin: config.signInUrl,
            Referer: signInPageUrl,
            "Sec-Fetch-Site": "same-origin",
            "Sec-Fetch-Mode": "navigate",
            "Sec-Fetch-Dest": "document",
            "Content-Type": "application/x-www-form-urlencoded"
        },
        body: params.toString()
    });
    const resumedUrl = redirectFrom(submitted, form.action, "POST /sign-in with the owner's credentials");
    if (resumedUrl !== authorizeHref) {
        throw new Error(`POST /sign-in redirected to ${resumedUrl} instead of back to the authorization request`);
    }
    if (!jar.hasPrefix(config.signInUrl, "__Host-")) {
        throw new Error("POST /sign-in did not set a __Host- sign-in cookie");
    }

    // 4. /authorize again, now signed in: back to the app's callback with a code and the same state.
    const callbackUrl = new URL(redirectFrom(await navigate(authorizeHref, "same-origin"), authorizeHref, "GET /authorize with a session"));
    if (`${callbackUrl.origin}${callbackUrl.pathname}` !== redirectUri) {
        throw new Error(`GET /authorize redirected to ${callbackUrl.href} instead of ${redirectUri}`);
    }
    if (callbackUrl.searchParams.get("error")) {
        throw new Error(`Sign-in returned error=${callbackUrl.searchParams.get("error")}`);
    }
    if (callbackUrl.searchParams.get("state") !== state) {
        throw new Error("Sign-in callback state mismatch");
    }
    const code = callbackUrl.searchParams.get("code");
    if (!code) {
        throw new Error("Sign-in callback did not include an authorization code");
    }

    const tokenBody = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        client_id: clientId,
        redirect_uri: redirectUri
    });
    const tokenRes = await http.request(`${config.signInUrl}/token`, {
        method: "POST",
        headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Origin: appUrl
        },
        body: tokenBody.toString()
    });
    assertFromNook(tokenRes, "POST /token");
    if (tokenRes.status !== 200) {
        throw new Error(`POST /token returned HTTP ${tokenRes.status}: ${tokenRes.text.slice(0, 200)}`);
    }
    // Without this header a browser on the app's origin cannot read the token.
    if (tokenRes.headers["access-control-allow-origin"] !== appUrl) {
        throw new Error(`POST /token answered access-control-allow-origin=${tokenRes.headers["access-control-allow-origin"] ?? "none"}, not ${appUrl}`);
    }
    const tokenJson = tokenRes.json();
    if (typeof tokenJson?.id_token !== "string" || !tokenJson.id_token || typeof tokenJson.refresh_token !== "string" || !tokenJson.refresh_token) {
        throw new Error(`POST /token response missing id_token or refresh_token: ${tokenRes.text.slice(0, 200)}`);
    }
    return { clientId, ...tokenJson };
}

function listProjectLeftovers(config) {
    const containers = runCommand("docker", ["ps", "-a", "--filter", `label=com.docker.compose.project=${config.project}`, "--format", "{{.Names}}"]).stdout.trim().split(/\r?\n/).filter(Boolean);
    const cliContainers = runCommand("docker", ["ps", "-a", "--filter", `name=^/${config.project}-cli-`, "--format", "{{.Names}}"]).stdout.trim().split(/\r?\n/).filter(Boolean);
    const networks = runCommand("docker", ["network", "ls", "--filter", `label=com.docker.compose.project=${config.project}`, "--format", "{{.Name}}"]).stdout.trim().split(/\r?\n/).filter(Boolean);
    const volumes = runCommand("docker", ["volume", "ls", "--filter", `label=com.docker.compose.project=${config.project}`, "--format", "{{.Name}}"]).stdout.trim().split(/\r?\n/).filter(Boolean);
    return { containers: [...containers, ...cliContainers], networks, volumes };
}

function formatLine(step) {
    const tag = `[${step.status}]`.padEnd(15);
    return `${tag} ${step.id}. ${step.title} — ${step.detail}`;
}

async function main() {
    const cliOptions = parseCliArgs(process.argv.slice(2));
    const config = loadConfig(cliOptions);
    const http = createProxyClient({
        bindAddr: config.bindAddr,
        httpsPort: config.httpsPort,
        caPem: config.caPem
    });

    const results = [];
    const state = {
        stackUp: false,
        ownerToken: null,
        app1Id: null,
        app1Url: null,
        app2Id: null,
        app2Url: null,
        guestCookie: null,
        todoText: null,
        controlApiNotBuilt: false,
        appRuntimeNotBuilt: false
    };

    async function runStep(id, title, fn) {
        try {
            const detail = await fn();
            const entry = { id, title, status: "pass", detail };
            results.push(entry);
            console.log(formatLine(entry));
            return true;
        }
        catch (error) {
            const status = error instanceof NotBuiltError ? "not built yet" : "fail";
            const detail = error instanceof Error ? error.message : String(error);
            const entry = { id, title, status, detail };
            results.push(entry);
            console.log(formatLine(entry));
            return false;
        }
    }

    try {
        await runStep("a", "Build image and start stack on fresh volume", async () => {
            dockerCompose(config, ["down", "-v", "--remove-orphans"], { allowFailure: true });
            runCommand("docker", ["build", "-t", config.image, "."]);
            dockerCompose(config, ["up", "-d"]);
            state.stackUp = true;
            const nookId = serviceContainerId(config, "nook");
            const traefikId = serviceContainerId(config, "traefik");
            return `started nook (${nookId.slice(0, 12)}) and traefik (${traefikId.slice(0, 12)})`;
        });

        await runStep("b", "Wait for health check over TLS through Traefik", async () => {
            if (!state.stackUp) throw new Error("stack did not start");
            await waitForServerReady(config, http);
            const missingAppUrl = appUrlForSlug(config, "e2e-missing-probe");
            const appProbe = await http.request(`${missingAppUrl}/`, { timeoutMs: 5000 });
            if (appProbe.status !== 404 || !appProbe.headers["x-request-id"]) {
                throw new Error(`App router TLS probe ${missingAppUrl}/ returned HTTP ${appProbe.status} (x-request-id=${appProbe.headers["x-request-id"] ?? "none"})`);
            }
            const wsProbeUrl = `${missingAppUrl.replace(/^https:/, "wss:")}/__nook/ws`;
            const wsProbeResult = await http.openWebSocket(wsProbeUrl, { timeoutMs: 5000 }).then(
                async (socket) => { await socket.close(); return "unexpected-open"; },
                (error) => error instanceof Error ? error.message : String(error)
            );
            if (!wsProbeResult.includes("HTTP 404")) {
                throw new Error(`App router WebSocket TLS probe ${wsProbeUrl} expected HTTP 404 from nook, got: ${wsProbeResult}`);
            }
            return `${config.publicUrl}/healthz 200 ok (TLS verified against CA, container healthy, app HostRegexp HTTP+WS router reached nook)`;
        });

        await runStep("c", "Check container runs as non-root and writes /data", async () => {
            if (!state.stackUp) throw new Error("stack did not start");
            const nookId = serviceContainerId(config, "nook");
            const uid = runCommand("docker", ["exec", nookId, "id", "-u"]).stdout.trim();
            const user = runCommand("docker", ["exec", nookId, "id", "-un"]).stdout.trim();
            if (uid === "0") {
                throw new Error(`Server container is running as root (uid=${uid}).`);
            }
            const probe = runCommand("docker", [
                "exec", nookId,
                "sh", "-c",
                "test -f /data/platform.sqlite && touch /data/.e2e-write-check && rm /data/.e2e-write-check"
            ], { allowFailure: true });
            if (probe.status !== 0) {
                throw new Error(`Non-root user ${user} (${uid}) could not write /data or platform.sqlite is missing: ${probe.stderr.trim()}`);
            }
            return `running as ${user} (uid ${uid}), /data/platform.sqlite present and /data writable`;
        });

        await runStep("d", "Create owner token with nook admin inside server container", async () => {
            if (!state.stackUp) throw new Error("stack did not start");
            const nookId = serviceContainerId(config, "nook");
            const { stdout } = runCommand("docker", [
                "exec", nookId,
                "nook", "admin", "token", "create",
                "--login", config.ownerLogin,
                "--name", "e2e-owner",
                "--personal",
                "--json"
            ]);
            const parsed = JSON.parse(stdout);
            if (!parsed.token || !parsed.id || parsed.login !== config.ownerLogin) {
                throw new Error(`Unexpected token response: ${stdout.trim()}`);
            }
            state.ownerToken = parsed.token;
            return `created personal token ${parsed.id} for ${parsed.login}`;
        });

        await runStep("e", "Deploy app from separate CLI container", async () => {
            if (!state.ownerToken) throw new Error("missing owner token from step d");
            const run = runInCliContainer(config, {
                env: {
                    NOOK_API: config.publicUrl,
                    NOOK_TOKEN: state.ownerToken
                },
                shellCommand: "mkdir -p /tmp/cli-home /tmp/work && cd /tmp/work && nook new todo-alpha --template todo --no-git >/dev/null && nook deploy /tmp/work/todo-alpha --json"
            });
            if (run.status !== 0) {
                const combined = `${run.stderr}\n${run.stdout}`.trim();
                const apiProbe = await http.request(`${config.publicUrl}/v1/apps`, {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${state.ownerToken}`,
                        "Content-Type": "application/json"
                    },
                    body: "{}"
                });
                if (apiProbe.status === 404 && apiProbe.headers["x-request-id"]) {
                    state.controlApiNotBuilt = true;
                    throw new NotBuiltError("control API POST /v1/apps returned 404 (not built yet)");
                }
                throw new Error(`CLI deploy exited ${run.status}: ${combined.slice(0, 400)}`);
            }
            const deployed = JSON.parse(run.stdout);
            if (!deployed.appId || !deployed.url) {
                throw new Error(`Deploy response missing appId or url: ${run.stdout.trim()}`);
            }
            assertAppUrlMatchesTemplate(config, deployed.url);
            state.app1Id = deployed.appId;
            state.app1Url = deployed.url.replace(/\/+$/, "");
            return `deployed ${state.app1Id} at ${state.app1Url}`;
        });

        await runStep("f", "Load app page, open TLS WebSocket, subscribe and mutate", async () => {
            if (state.controlApiNotBuilt) {
                state.appRuntimeNotBuilt = true;
                throw new NotBuiltError("depends on step e (control API and app runtime not built yet)");
            }
            if (!state.app1Url) throw new Error("missing app URL from step e");
            const jar = new CookieJar();
            const page = await http.request(`${state.app1Url}/`, {
                headers: {
                    Accept: "text/html",
                    "Sec-Fetch-Site": "none",
                    "Sec-Fetch-Mode": "navigate",
                    "Sec-Fetch-Dest": "document"
                }
            });
            if (page.status === 404) {
                state.appRuntimeNotBuilt = true;
                throw new NotBuiltError("app runtime GET / returned 404 (not built yet)");
            }
            if (page.status !== 200 || !String(page.headers["content-type"] ?? "").includes("text/html")) {
                throw new Error(`GET ${state.app1Url}/ returned HTTP ${page.status} (${page.headers["content-type"] ?? "no content-type"})`);
            }
            jar.storeFrom(state.app1Url, page.setCookies);

            const sessionRes = await http.request(`${state.app1Url}/__nook/auth/session`, {
                method: "POST",
                headers: {
                    Origin: state.app1Url,
                    "Sec-Fetch-Site": "same-origin",
                    ...(jar.headerFor(state.app1Url) ? { Cookie: jar.headerFor(state.app1Url) } : {})
                }
            });
            if (sessionRes.status !== 200) {
                throw new Error(`POST /__nook/auth/session returned HTTP ${sessionRes.status}: ${sessionRes.text.slice(0, 200)}`);
            }
            jar.storeFrom(state.app1Url, sessionRes.setCookies);
            const guestCookie = jar.headerFor(state.app1Url);
            if (!guestCookie) {
                throw new Error("App did not set a guest session cookie.");
            }
            state.guestCookie = guestCookie;

            const todoText = `e2e-todo-${Date.now()}`;
            const wsUrl = `${state.app1Url.replace(/^https:/, "wss:")}/__nook/ws`;
            const socket = await http.openWebSocket(wsUrl, {
                headers: {
                    Origin: state.app1Url,
                    "Sec-Fetch-Site": "same-origin",
                    Cookie: guestCookie
                }
            });
            try {
                const authFrame = await socket.waitFor((msg) => msg.op === "auth.result", "initial auth.result");
                if (!authFrame.auth?.isGuest) {
                    throw new Error(`Expected guest auth.result, got ${JSON.stringify(authFrame)}`);
                }
                socket.send({ id: 1, op: "query.subscribe", name: "todos", args: [] });
                const initial = await socket.waitFor((msg) => msg.op === "query.result" && msg.id === 1, "initial todos query.result");
                if (!initial.ok || !Array.isArray(initial.data)) {
                    throw new Error(`Unexpected initial todos result: ${JSON.stringify(initial)}`);
                }
                socket.send({ id: 2, op: "mutation.run", name: "addTodo", args: [{ text: todoText }] });
                let sawMutation = false;
                let sawUpdate = false;
                const deadline = Date.now() + 15_000;
                while ((!sawMutation || !sawUpdate) && Date.now() < deadline) {
                    const frame = await socket.nextMessage(Math.max(100, deadline - Date.now()));
                    if (frame.op === "mutation.result" && frame.id === 2) {
                        if (!frame.ok) throw new Error(`addTodo failed: ${JSON.stringify(frame)}`);
                        sawMutation = true;
                    }
                    else if (frame.op === "query.result" && frame.name === "todos" && frame.invalidation === true) {
                        if (Array.isArray(frame.data) && frame.data.some((row) => row?.text === todoText)) {
                            sawUpdate = true;
                        }
                    }
                    else if (frame.op === "error" && frame.id === 2) {
                        throw new Error(`addTodo error: ${frame.error}`);
                    }
                }
                if (!sawMutation || !sawUpdate) {
                    throw new Error(`Missing confirmation after addTodo (mutation=${sawMutation}, update=${sawUpdate})`);
                }
            }
            finally {
                await socket.close();
            }
            state.todoText = todoText;
            return `loaded HTML, opened wss:// through Traefik, subscribed to todos, added "${todoText}" and received live update`;
        });

        await runStep("g", "Deploy second app and verify both answer on their own addresses", async () => {
            if (state.controlApiNotBuilt) {
                throw new NotBuiltError("depends on step e (control API and app runtime not built yet)");
            }
            if (!state.app1Url || !state.ownerToken) throw new Error("missing first app or owner token");
            const run = runInCliContainer(config, {
                env: {
                    NOOK_API: config.publicUrl,
                    NOOK_TOKEN: state.ownerToken
                },
                shellCommand: "mkdir -p /tmp/cli-home /tmp/work && cd /tmp/work && nook new todo-beta --template todo --no-git >/dev/null && nook deploy /tmp/work/todo-beta --json"
            });
            if (run.status !== 0) {
                throw new Error(`Second CLI deploy exited ${run.status}: ${(run.stderr || run.stdout).trim().slice(0, 400)}`);
            }
            const deployed = JSON.parse(run.stdout);
            if (!deployed.appId || !deployed.url) {
                throw new Error(`Second deploy missing appId or url: ${run.stdout.trim()}`);
            }
            assertAppUrlMatchesTemplate(config, deployed.url);
            state.app2Id = deployed.appId;
            state.app2Url = deployed.url.replace(/\/+$/, "");
            if (state.app2Url === state.app1Url || state.app2Id === state.app1Id) {
                throw new Error(`Second app collided with first app (${state.app1Url})`);
            }
            const [page1, page2, status1, status2] = await Promise.all([
                http.request(`${state.app1Url}/`, { headers: { Accept: "text/html" } }),
                http.request(`${state.app2Url}/`, { headers: { Accept: "text/html" } }),
                http.request(`${state.app1Url}/api/status`),
                http.request(`${state.app2Url}/api/status`)
            ]);
            if (page1.status !== 200 || !page1.text.includes("todo-alpha")) {
                throw new Error(`App 1 ${state.app1Url}/ returned HTTP ${page1.status} without expected title todo-alpha`);
            }
            if (page2.status !== 200 || !page2.text.includes("todo-beta")) {
                throw new Error(`App 2 ${state.app2Url}/ returned HTTP ${page2.status} without expected title todo-beta`);
            }
            if (status1.status !== 200 || status1.text.trim() !== "ok" || status2.status !== 200 || status2.text.trim() !== "ok") {
                throw new Error(`/api/status check failed (app1=${status1.status}/${status1.text.trim()}, app2=${status2.status}/${status2.text.trim()})`);
            }
            return `${state.app1Url} (todo-alpha) and ${state.app2Url} (todo-beta) both answer independently`;
        });

        await runStep("h", "Stop and restart stack on same volume, verify data persists", async () => {
            if (state.controlApiNotBuilt || state.appRuntimeNotBuilt) {
                throw new NotBuiltError("depends on step f (app runtime and persisted app data not built yet)");
            }
            if (!state.app1Url || !state.guestCookie || !state.todoText) {
                throw new Error("missing app data from step f");
            }
            dockerCompose(config, ["down"]);
            dockerCompose(config, ["up", "-d"]);
            await waitForServerReady(config, http);
            const rows = await readTodosAsGuest(http, state.app1Url, state.guestCookie);
            if (!rows.some((row) => row?.text === state.todoText)) {
                throw new Error(`Todo "${state.todoText}" not found after restart (got ${rows.length} rows)`);
            }
            return `todo "${state.todoText}" survived full stop/start on the same volume`;
        });

        await runStep("i", "SIGKILL server container, let restart, verify data persists", async () => {
            if (state.controlApiNotBuilt || state.appRuntimeNotBuilt) {
                throw new NotBuiltError("depends on step f (app runtime and persisted app data not built yet)");
            }
            if (!state.app1Url || !state.guestCookie || !state.todoText) {
                throw new Error("missing app data from step f");
            }
            const nookId = serviceContainerId(config, "nook");
            const [beforeStartedAt, beforeRestartsRaw] = runCommand("docker", ["inspect", "--format", "{{.State.StartedAt}}|{{.RestartCount}}", nookId]).stdout.trim().split("|");
            const beforeRestarts = Number(beforeRestartsRaw);
            // Kill the nook serve process with SIGKILL inside the container (init: true) so Docker treats it as a crash and auto-restarts it.
            runCommand("docker", [
                "exec", nookId,
                "node", "-e",
                "const fs = require('node:fs'); let killed = 0; for (const p of fs.readdirSync('/proc')) { if (/^\\d+$/.test(p) && Number(p) > 1 && Number(p) !== process.pid) { try { const cmd = fs.readFileSync('/proc/' + p + '/cmdline', 'utf8'); if (cmd.includes('nook') && cmd.includes('serve')) { process.kill(Number(p), 'SIGKILL'); killed += 1; } } catch {} } } if (killed === 0) process.exit(1);"
            ], { allowFailure: true });
            await pollUntil(async () => {
                const { stdout } = runCommand("docker", ["inspect", "--format", "{{.State.Running}}|{{.State.StartedAt}}|{{.RestartCount}}", nookId]);
                const [running, startedAt, restartsRaw] = stdout.trim().split("|");
                if (running !== "true" || startedAt === beforeStartedAt || Number(restartsRaw) <= beforeRestarts) {
                    throw new Error(`waiting for auto-restart (running=${running}, restarts=${restartsRaw})`);
                }
            }, { timeoutMs: 30_000, intervalMs: 500, label: "server restart after SIGKILL" });
            await waitForServerReady(config, http);
            const rows = await readTodosAsGuest(http, state.app1Url, state.guestCookie);
            if (!rows.some((row) => row?.text === state.todoText)) {
                throw new Error(`Todo "${state.todoText}" not found after SIGKILL (got ${rows.length} rows)`);
            }
            return `server auto-restarted after SIGKILL and todo "${state.todoText}" persisted`;
        });

        await runStep("j", "Sign in as the owner like a browser, use the app as them, sign out", async () => {
            if (!state.app1Url || !state.ownerToken) throw new Error("missing app or owner token");
            const app = state.app1Url;
            const me = await http.request(`${config.publicUrl}/v1/me`, { headers: { Authorization: `Bearer ${state.ownerToken}` } });
            assertFromNook(me, "GET /v1/me");
            const owner = me.status === 200 ? me.json().user : null;
            if (owner?.login !== config.ownerLogin || !owner.id) {
                throw new Error(`GET /v1/me returned HTTP ${me.status}: ${me.text.slice(0, 200)}`);
            }
            const expectedUserId = `local:${owner.id}`;

            const page = await http.request(`${app}/`, { headers: { Accept: "text/html" } });
            if (!page.text.includes(`"authBaseUrl":${JSON.stringify(config.signInUrl)}`)) {
                throw new Error(`The app page does not point the browser client at ${config.signInUrl} for sign-in`);
            }

            const tokens = await runBrowserSignIn(config, http, app, { login: config.ownerLogin, password: config.ownerPassword });

            // The requests the browser client makes with the token: the session route, then the WebSocket handshake.
            const askSession = () => http.request(`${app}/__nook/auth/session`, {
                method: "POST",
                headers: { Authorization: `Bearer ${tokens.id_token}`, Origin: app, "Sec-Fetch-Site": "same-origin" }
            });
            const connectSocket = async () => {
                const socket = await http.openWebSocket(`${app.replace(/^https:/, "wss:")}/__nook/ws`, {
                    protocols: ["nook.auth.v1"],
                    headers: { Origin: app, "Sec-Fetch-Site": "same-origin" }
                });
                try {
                    socket.send({ op: "auth.connect", token: tokens.id_token });
                    return await socket.nextMessage(10_000).then((frame) => ({ frame }), (error) => ({ closed: error.message }));
                }
                finally {
                    await socket.close();
                }
            };
            const signedInAs = (auth) => auth?.isSignedIn === true && auth.isGuest === false && auth.provider === "local" && auth.userId === expectedUserId;

            const before = await askSession();
            assertFromNook(before, "Signed-in POST /__nook/auth/session");
            if (before.status !== 200 || !signedInAs(before.json().auth)) {
                throw new Error(`The app did not accept the token as ${expectedUserId}: HTTP ${before.status} ${before.text.slice(0, 200)}`);
            }
            const live = await connectSocket();
            if (live.frame?.op !== "auth.result" || !signedInAs(live.frame.auth)) {
                throw new Error(`Signed-in WebSocket was not accepted as ${expectedUserId}: ${live.closed ?? JSON.stringify(live.frame)}`);
            }

            // Sign out the way signOut() in src/client/auth.ts does: revoke the refresh token, then end the app session.
            const revoke = await http.request(`${config.signInUrl}/revoke`, {
                method: "POST",
                headers: { Origin: app, "Content-Type": "application/x-www-form-urlencoded" },
                body: new URLSearchParams({ client_id: tokens.clientId, token: tokens.refresh_token }).toString()
            });
            assertFromNook(revoke, "POST /revoke");
            const appSignOut = await http.request(`${app}/__nook/auth/sign-out`, { method: "POST", headers: { Origin: app, "Sec-Fetch-Site": "same-origin" } });
            assertFromNook(appSignOut, "POST /__nook/auth/sign-out");
            if (revoke.status !== 200 || appSignOut.status !== 200) {
                throw new Error(`Sign-out failed: /revoke HTTP ${revoke.status}, /__nook/auth/sign-out HTTP ${appSignOut.status}`);
            }

            // The identity token has not expired, so only the ended sign-in session can make the app refuse it.
            const after = await askSession();
            assertFromNook(after, "POST /__nook/auth/session after sign-out");
            if (after.status !== 401) {
                throw new Error(`After sign-out the app answered the same token with HTTP ${after.status}, not 401: ${after.text.slice(0, 200)}`);
            }
            const refused = await connectSocket();
            if (refused.frame || !refused.closed.startsWith("WebSocket closed")) {
                throw new Error(`After sign-out the WebSocket was not closed on the token: ${refused.frame ? JSON.stringify(refused.frame) : refused.closed}`);
            }
            const refresh = await http.request(`${config.signInUrl}/token`, {
                method: "POST",
                headers: { Origin: app, "Content-Type": "application/x-www-form-urlencoded" },
                body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: tokens.clientId }).toString()
            });
            assertFromNook(refresh, "POST /token with the revoked refresh token");
            if (refresh.status !== 400 || refresh.json().error !== "invalid_grant") {
                throw new Error(`After sign-out the refresh token was answered with HTTP ${refresh.status}: ${refresh.text.slice(0, 200)}`);
            }
            return `signed in as ${config.ownerLogin} (PKCE, form, code, token); app accepted ${expectedUserId} over HTTP and WebSocket; after sign-out the same token got 401, a closed socket, and a refused refresh`;
        });

        await runStep("k", "Verify app inspection refused without credential and works with token", async () => {
            if (!state.app1Url || !state.app1Id || !state.ownerToken) {
                throw new Error("missing app or owner token");
            }
            // With no credential nook answers 401, which `nook inspect` reports as "Inspection needs an owner's credential".
            const unauth = await http.request(`${state.app1Url}/__nook/manifest`);
            assertFromNook(unauth, "Unauthenticated GET /__nook/manifest");
            if (unauth.status !== 401) {
                throw new Error(`Unauthenticated GET /__nook/manifest returned HTTP ${unauth.status} (expected 401)`);
            }
            const app1Host = new URL(state.app1Url).host;
            const run = runInCliContainer(config, {
                extraHosts: [app1Host],
                env: {
                    NOOK_API: config.publicUrl,
                    NOOK_TOKEN: state.ownerToken
                },
                shellCommand: `mkdir -p /tmp/cli-home && nook inspect ${JSON.stringify(state.app1Id)} --json`
            });
            if (run.status !== 0) {
                throw new Error(`nook inspect exited ${run.status}: ${(run.stderr || run.stdout).trim().slice(0, 400)}`);
            }
            const manifest = JSON.parse(run.stdout);
            if (manifest.appId !== state.app1Id || !Array.isArray(manifest.queries) || !manifest.queries.includes("todos")) {
                throw new Error(`Unexpected inspect manifest: ${run.stdout.slice(0, 300)}`);
            }
            return `unauthenticated /__nook/manifest refused (HTTP ${unauth.status}), nook inspect ${state.app1Id} succeeded with owner token`;
        });

        const checkProxy = () => runInCliContainer(config, {
            extraHosts: [new URL(appUrlForSlug(config, "proxy-check")).host],
            shellCommand: `mkdir -p /tmp/cli-home && nook check-proxy --api ${JSON.stringify(config.publicUrl)}`
        });
        /** Recreates Traefik, with `extraFiles` on top of the stack's own, and waits until the probe shows the CSP it should. */
        const switchProxy = async (extraFiles, csp) => {
            dockerCompose(config, ["up", "-d", "traefik"], { extraFiles });
            await pollUntil(async () => {
                const res = await http.request(`${config.publicUrl}/__nook/proxy-check`, { timeoutMs: 4000 });
                assertFromNook(res, "GET /__nook/proxy-check");
                if (res.headers["content-security-policy"] !== csp) {
                    throw new Error(`content-security-policy is ${JSON.stringify(res.headers["content-security-policy"])}`);
                }
            }, { timeoutMs: 30_000, intervalMs: 500, label: `Traefik answering with content-security-policy ${csp}` });
        };
        const nookCsp = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

        await runStep("l", "nook check-proxy passes behind the stack's Traefik", async () => {
            if (!state.stackUp) throw new Error("stack did not start");
            const run = checkProxy();
            if (run.status !== 0 || !run.stdout.includes("Every header arrived as Nook sent it.")) {
                throw new Error(`nook check-proxy exited ${run.status}: ${(run.stdout + run.stderr).trim().slice(0, 600)}`);
            }
            return run.stdout.trim().split("\n").slice(0, -1).map((line) => line.replace(/^ok\s+/, "")).join("; ");
        });

        await runStep("m", "nook check-proxy fails behind a Traefik that rewrites the security headers", async () => {
            if (!state.stackUp) throw new Error("stack did not start");
            await switchProxy([REWRITING_PROXY_FILE], "default-src 'self'");
            try {
                const run = checkProxy();
                const named = [
                    `content-security-policy: arrived as "default-src 'self'". Nook sent "${nookCsp}"`,
                    `x-frame-options: missing. Nook sent "DENY"`,
                    `content-security-policy: arrived as "default-src 'self'". Nook sent "default-src 'none'; sandbox"`,
                    "4 of 4 checks failed."
                ];
                if (run.status !== 1 || !named.every((text) => run.stdout.includes(text))) {
                    throw new Error(`expected exit 1 naming the rewritten headers, got exit ${run.status}: ${(run.stdout + run.stderr).trim().slice(0, 800)}`);
                }
            }
            finally {
                await switchProxy([], nookCsp);
            }
            return "exit 1, naming content-security-policy as rewritten and x-frame-options as missing on the platform address, and the stored-file content-security-policy as rewritten on the app address, over HTTP/2 and HTTP/1.1; Traefik restored afterwards";
        });
    }
    finally {
        await runStep("n", config.keep ? "Keep stack running (--keep)" : "Tear down stack and remove volume", async () => {
            if (config.keep) {
                return `stack left running at ${config.publicUrl} (stop with: docker compose -p ${config.project} --env-file ${config.envFilePath} -f deploy/compose.yml -f deploy/compose.local.yml down -v)`;
            }
            dockerCompose(config, ["down", "-v", "--remove-orphans"]);
            const leftovers = listProjectLeftovers(config);
            const total = leftovers.containers.length + leftovers.networks.length + leftovers.volumes.length;
            if (total > 0) {
                throw new Error(`Leftover Docker resources after teardown: ${JSON.stringify(leftovers)}`);
            }
            return "stack stopped and removed with no containers, networks, or volumes left behind";
        });
    }

    const passed = results.filter((step) => step.status === "pass").length;
    const notBuilt = results.filter((step) => step.status === "not built yet").length;
    const failed = results.filter((step) => step.status === "fail").length;
    console.log(`\nSummary: ${passed} passed, ${notBuilt} not built yet, ${failed} failed (total ${results.length})`);
    if (failed > 0 || notBuilt > 0) {
        process.exit(1);
    }
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
});
