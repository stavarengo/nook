#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CookieJar, createProxyClient, parseHtmlForm } from "./e2e-http.mjs";
import { checkVolumeRecovery } from "./e2e-restore.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const PAGES = ["docs/self-hosting.md", "README.md", "docs/first-app.md", "docs/operations.md"];
const PROJECT = process.env.NOOK_DOCS_PROJECT || "nook-docs";
const LAPTOP = `${PROJECT}-laptop`;
const LAPTOP_IMAGE = "node:22";
const REGISTRY = `${PROJECT}-registry`;
const RELEASES = "https://github.com/stavarengo/nook/releases";
const { version } = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
// The names the pages use, and the placeholders whose values change on every run.
const DOC_PLATFORM_HOST = "nook.example.test";
const DOC_APP_HOST = /\b([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)-nook\.example\.test\b/g;
const DOC_TEMPLATE = "https://{app}-nook.example.test";
const UNBOUND_PLACEHOLDERS = new Set(["time", "databases", "files", "bytes"]);
// Commands run with standard error sent into standard output, so a page's output block is compared with the lines in the
// order the commands wrote them, as a terminal shows them, not in the order two pipes happened to deliver them.
const SHELL_PRELUDE = "set -euo pipefail\nexec 2>&1";

function shellBlock(script, state) {
    return `${SHELL_PRELUDE}\n${script}\nblock_status=$?\nprintf '\\n__STATE__\\n'; pwd${state ? "; env" : ""}\nexit "$block_status"`;
}

function usage() {
    console.log(`Usage: node scripts/e2e-docs.mjs [--env-file <path>] [--keep]

Runs the commands of ${PAGES.join(" and ")} against a fresh Docker stack and compares their output with the pages.
  --env-file <path>  untracked env file in the shape of deploy/.env.local.example (default: NOOK_E2E_ENV_FILE or tmp/e2e.env)
  --keep             leave the stack and the laptop container running

The Compose project is named nook-docs. Set NOOK_DOCS_PROJECT to use another name, for example to run beside another stack.`);
}

function parseArgs(argv) {
    const options = { envFile: process.env.NOOK_E2E_ENV_FILE || "tmp/e2e.env", keep: false };
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === "--help" || arg === "-h") { usage(); process.exit(0); }
        else if (arg === "--keep") options.keep = true;
        else if (arg === "--env-file") options.envFile = argv[(index += 1)];
        else if (arg.startsWith("--env-file=")) options.envFile = arg.slice("--env-file=".length);
        else throw new Error(`Unknown option ${arg}. Run node scripts/e2e-docs.mjs --help.`);
    }
    return options;
}

function readEnvFile(path) {
    const values = {};
    for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
        const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
        if (match) values[match[1]] = match[2].trim().replace(/^(['"])(.*)\1$/, "$2");
    }
    return values;
}

function run(command, args, { cwd = REPO, env = process.env, input, allowFailure = false } = {}) {
    const result = spawnSync(command, args, { cwd, env, input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (result.error) throw result.error;
    if (result.status !== 0 && !allowFailure) {
        throw new Error(`${command} ${args.join(" ")} exited with ${result.status}:\n${`${result.stderr}\n${result.stdout}`.trim()}`);
    }
    return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** The checked blocks of a page: each command block with the marker above it and the text block under it, if any. */
function parsePage(page) {
    const lines = readFileSync(join(REPO, page), "utf8").split("\n");
    const blocks = [];
    let marker = null;
    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        const found = /^<!-- check: (\S+)(?: (.*?))? -->$/.exec(line);
        if (found) {
            marker = { where: found[1], rest: found[2] ?? "", line: index + 1 };
            continue;
        }
        if (line !== "```sh") continue;
        if (!marker || marker.line !== index) {
            throw new Error(`${page}:${index + 1}: a command block has no <!-- check: ... --> line right above it.`);
        }
        const start = index + 1;
        const body = [];
        for (index += 1; lines[index] !== "```"; index += 1) body.push(lines[index]);
        let next = index + 1;
        while (lines[next] === "") next += 1;
        let expected = null;
        if (lines[next] === "```text") {
            expected = [];
            for (next += 1; lines[next] !== "```"; next += 1) expected.push(lines[next]);
            index = next;
        }
        const options = new Set(marker.rest.split(" ").filter(Boolean));
        blocks.push({ page, line: start, where: marker.where, options, reason: marker.rest, script: body.join("\n"), expected });
        marker = null;
    }
    return blocks;
}

function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Matches output lines against expected lines, where `...` stands for any number of lines and `<name>` for text within a line. */
function matchOutput(expected, actual, bindings) {
    const trim = (rows) => {
        const copy = rows.map((row) => row.replace(/\s+$/, ""));
        while (copy.length && copy[0] === "") copy.shift();
        while (copy.length && copy.at(-1) === "") copy.pop();
        return copy;
    };
    const want = trim(expected);
    const sqliteWarning = /^\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature and might change at any time\r?\n(?:\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\r?\n)?/gm;
    const got = trim(actual.replace(sqliteWarning, "").replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/));
    const lineMatcher = (pattern) => {
        const names = [];
        const source = pattern.split(/(<[a-z][a-z-]*>)/).map((part) => {
            const placeholder = /^<([a-z][a-z-]*)>$/.exec(part);
            if (!placeholder) return escapeRegExp(part);
            names.push(placeholder[1]);
            return "(.+?)";
        }).join("");
        return { regex: new RegExp(`^${source}$`), names };
    };
    const matchers = want.map((line) => line === "..." ? null : lineMatcher(line));
    const attempt = (wi, gi, bound) => {
        if (wi === want.length) return gi === got.length ? bound : null;
        if (matchers[wi] === null) {
            for (let skip = gi; skip <= got.length; skip += 1) {
                const result = attempt(wi + 1, skip, bound);
                if (result) return result;
            }
            return null;
        }
        if (gi === got.length) return null;
        const found = matchers[wi].regex.exec(got[gi]);
        if (!found) return null;
        const next = { ...bound };
        for (const [position, name] of matchers[wi].names.entries()) {
            if (UNBOUND_PLACEHOLDERS.has(name)) continue;
            if (next[name] !== undefined && next[name] !== found[position + 1]) return null;
            next[name] = found[position + 1];
        }
        return attempt(wi + 1, gi + 1, next);
    };
    return attempt(0, 0, bindings);
}

function loadConfig(envFile) {
    const path = resolve(REPO, envFile);
    if (!existsSync(path)) {
        throw new Error(`Missing env file ${path}. Copy deploy/.env.local.example to ${envFile} and fill it in.`);
    }
    const env = readEnvFile(path);
    for (const key of ["NOOK_PUBLIC_URL", "NOOK_APP_URL_TEMPLATE", "NOOK_OWNER_LOGIN", "NOOK_OWNER_PASSWORD_SECRET", "NOOK_TLS_CERT_FILE", "NOOK_TLS_KEY_FILE", "NOOK_TLS_CA_FILE"]) {
        if (!env[key]) throw new Error(`${key} must be set in ${path}.`);
    }
    const publicUrl = new URL(env.NOOK_PUBLIC_URL).origin;
    return {
        source: path,
        env,
        publicUrl,
        platformHost: new URL(publicUrl).host,
        template: env.NOOK_APP_URL_TEMPLATE,
        owner: { login: env.NOOK_OWNER_LOGIN, password: env.NOOK_OWNER_PASSWORD_SECRET },
        caFile: env.NOOK_TLS_CA_FILE,
        bindAddr: env.NOOK_BIND_ADDR || "127.0.0.1",
        httpsPort: Number(env.NOOK_HTTPS_PORT || 443)
    };
}

function appHost(config, slug) {
    return new URL(config.template.replace("{app}", slug)).host;
}

/** The page's example names replaced with the stack's real ones. */
function toReal(config, text) {
    return text
        .replaceAll(DOC_TEMPLATE, config.template)
        .replace(DOC_APP_HOST, (_, slug) => appHost(config, slug))
        .replaceAll(DOC_PLATFORM_HOST, config.platformHost);
}

function fillPlaceholders(text, bindings, where) {
    return text.replace(/<([a-z][a-z-]*)>/g, (all, name) => {
        if (bindings[name] === undefined) throw new Error(`${where} uses ${all} before any output showed it.`);
        return bindings[name];
    });
}

function leftovers() {
    const list = (args) => run("docker", args).stdout.split("\n").filter(Boolean);
    return [
        ...list(["ps", "-a", "--filter", `label=io.nook.restore.hold=${PROJECT}`, "--format", "container {{.Names}}"]),
        ...list(["ps", "-a", "--filter", `label=com.docker.compose.project=${PROJECT}`, "--format", "container {{.Names}}"]),
        ...[LAPTOP, REGISTRY].flatMap(name => list(["ps", "-a", "--filter", `name=^/${name}$`, "--format", "container {{.Names}}"])),
        ...list(["network", "ls", "--filter", `label=com.docker.compose.project=${PROJECT}`, "--format", "network {{.Name}}"]),
        ...list(["volume", "ls", "--filter", `label=io.nook.restore.project=${PROJECT}`, "--format", "volume {{.Name}}"]),
        ...list(["volume", "ls", "--filter", `label=com.docker.compose.project=${PROJECT}`, "--format", "volume {{.Name}}"])
    ];
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    const config = loadConfig(options.envFile);
    const http = createProxyClient({ bindAddr: config.bindAddr, httpsPort: config.httpsPort, caPem: readFileSync(config.caFile, "utf8") });
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(PROJECT)) throw new Error("Invalid Compose project name.");
    process.env.COMPOSE_PROJECT_NAME = PROJECT;
    delete process.env.COMPOSE_FILE;
    const existing = leftovers();
    if (existing.length) throw new Error(`Choose a fresh NOOK_DOCS_PROJECT or remove the previous test stack: ${existing.join(", ")}`);
    mkdirSync(join(REPO, "tmp"), { recursive: true });
    const work = mkdtempSync(join(REPO, "tmp", `${PROJECT}.`));
    const deploy = join(work, "nook-server");
    const envCopy = join(deploy, ".env");
    const composePrefix = `docker compose --project-directory '${deploy}' --env-file '${envCopy}'`;
    const proxyNetwork = `${PROJECT}_proxy`;
    const results = [];
    const state = { serverCwd: work, laptopCwd: "/root", laptopEnv: null, knownHosts: new Set() };
    let releaseUrl, image;

    function port(container, servicePort) {
        return run("docker", ["port", container, servicePort]).stdout.trim().split(":").at(-1);
    }

    function prepareRelease() {
        run("pnpm", ["build"]);
        run("pnpm", ["pack", "--pack-destination", work]);
        const filename = `nook-${version}.tgz`;
        const assets = join(work, "releases");
        const latest = join(assets, "latest/download");
        const pinned = join(assets, `download/v${version}`);
        mkdirSync(latest, { recursive: true });
        mkdirSync(pinned, { recursive: true });
        renameSync(join(work, filename), join(pinned, filename));
        linkSync(join(pinned, filename), join(latest, "nook.tgz"));
        run("docker", ["run", "-d", "--name", LAPTOP, "-p", "127.0.0.1::8000", "-e", "NODE_EXTRA_CA_CERTS=/root/ca.crt", "-w", "/root", LAPTOP_IMAGE, "sleep", "infinity"]);
        run("docker", ["cp", assets, `${LAPTOP}:/tmp/releases`]);
        run("docker", ["exec", "-d", LAPTOP, "python3", "-m", "http.server", "8000", "--directory", "/tmp/releases"]);
        releaseUrl = `http://127.0.0.1:${port(LAPTOP, "8000/tcp")}`;

        run("docker", ["run", "--rm", "-d", "--name", REGISTRY, "-p", "127.0.0.1::5000", "registry:2"]);
        image = `127.0.0.1:${port(REGISTRY, "5000/tcp")}/nook:${version}`;
        run("docker", ["build", "-t", image, "."]);
        run("docker", ["push", image]);
        run("docker", ["image", "rm", image]);
        console.log(`Testing the release tarball at ${releaseUrl} and the server image at ${image}.`);
    }

    function configureStack() {
        const defaults = JSON.parse(run("docker", ["compose", "config", "--format", "json"], { cwd: deploy }).stdout);
        assert.equal(defaults.services.nook.image, `ghcr.io/stavarengo/nook:${version}`);
        assert.ok(!existsSync(join(deploy, "nook.tgz")), "setup must remove the downloaded archive");
        assert.ok(!defaults.services.nook.build, "the release Compose file must run without a checkout");
        renameSync(join(deploy, "compose.yml"), join(deploy, "compose.release.yml"));
        writeFileSync(join(deploy, "compose.yml"), JSON.stringify({ include: [{ path: ["compose.release.yml", join(REPO, "deploy/compose.local.yml")] }] }));
        chmodSync(envCopy, 0o600);
        writeFileSync(envCopy, `${readFileSync(config.source, "utf8")}\nNOOK_IMAGE=${image}\nCOMPOSE_PROJECT_NAME=${PROJECT}\nNOOK_ALLOW_GUEST_UPLOADS=true\n`);
        const model = JSON.parse(run("docker", ["compose", "config", "--format", "json"], { cwd: deploy }).stdout);
        assert.equal(model.name, PROJECT);
        assert.equal(model.volumes.nook_data.name, `${PROJECT}_nook_data`);
        assert.equal(model.services.nook.image, image);
    }

    function traefikIp() {
        const id = run("bash", ["-c", `${composePrefix} ps -q traefik`]).stdout.trim();
        return run("docker", ["inspect", "--format", `{{(index .NetworkSettings.Networks "${proxyNetwork}").IPAddress}}`, id]).stdout.trim();
    }

    function ensureLaptop() {
        if (state.laptopEnv) return;
        run("docker", ["network", "connect", proxyNetwork, LAPTOP]);
        run("docker", ["cp", config.caFile, `${LAPTOP}:/root/ca.crt`]);
        run("docker", ["exec", LAPTOP, "bash", "-ec", "cp /root/ca.crt /usr/local/share/ca-certificates/nook-check-ca.crt && update-ca-certificates >/dev/null"]);
        state.laptopEnv = Object.fromEntries(run("docker", ["exec", LAPTOP, "env"]).stdout.split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
    }

    /** Points every host the script names at the stack's Traefik, as DNS would on a real network. */
    function addLaptopHosts(script) {
        const names = [...script.matchAll(/https?:\/\/([a-z0-9.-]+)/g)].map(found => found[1]);
        const [prefix, suffix] = new URL(config.template).host.split("{app}");
        const hosts = new Set([config.platformHost, ...names.filter(host => host.startsWith(prefix) && host.endsWith(suffix))]);
        const ip = traefikIp();
        for (const host of hosts) {
            if (host === "localhost" || host === "127.0.0.1" || state.knownHosts.has(host)) continue;
            run("docker", ["exec", LAPTOP, "bash", "-c", `echo '${ip} ${host}' >> /etc/hosts`]);
            state.knownHosts.add(host);
        }
    }

    function laptopExec(script) {
        const envArgs = Object.entries(state.laptopEnv).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
        const wrapped = shellBlock(script, true);
        return spawn("docker", ["exec", "-w", state.laptopCwd, ...envArgs, LAPTOP, "bash", "-c", wrapped], { stdio: ["ignore", "pipe", "pipe"] });
    }

    function collect(child, onOutput) {
        let output = "";
        const take = (chunk) => { output += chunk; onOutput?.(output); };
        child.stdout.setEncoding("utf8").on("data", take);
        child.stderr.setEncoding("utf8").on("data", take);
        return new Promise((resolveExit) => child.on("close", (code) => resolveExit({ code, output })));
    }

    function splitState(output) {
        const at = output.lastIndexOf("\n__STATE__\n");
        if (at === -1) return { shown: output, cwd: null, env: null };
        const [cwd, ...envLines] = output.slice(at + "\n__STATE__\n".length).split("\n").filter(Boolean);
        const env = Object.fromEntries(envLines.filter((line) => line.includes("=")).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
        return { shown: output.slice(0, at), cwd, env };
    }

    async function runServer(script, env = process.env) {
        const real = script
            .replaceAll(RELEASES, releaseUrl)
            .replace(/(^|\s)curl (?=[^\n]*https:\/\/)/gm, `$1curl --cacert '${config.caFile}' --connect-to ::${config.bindAddr}:${config.httpsPort} `);
        const wrapped = shellBlock(real, false);
        const { code, output } = await collect(spawn("bash", ["-c", wrapped], { cwd: state.serverCwd, env, stdio: ["ignore", "pipe", "pipe"] }));
        const { shown, cwd } = splitState(output);
        if (cwd) state.serverCwd = cwd;
        return { code, output: shown };
    }

    async function runLaptop(block, script) {
        ensureLaptop();
        script = script.replaceAll(RELEASES, "http://127.0.0.1:8000");
        // A command can reach an address that only its output names, as nook check-proxy does.
        addLaptopHosts(`${script}\n${toReal(config, (block.expected ?? []).join("\n"))}`);
        if (block.options.has("background")) {
            const lines = script.split("\n");
            while (/^cd \S+$/.test(lines[0] ?? "")) state.laptopCwd = resolve(state.laptopCwd, lines.shift().slice(3));
            const envArgs = Object.entries(state.laptopEnv).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
            const log = `/tmp/background-${block.line}.log`;
            run("docker", ["exec", "-d", "-w", state.laptopCwd, ...envArgs, LAPTOP, "bash", "-c", `${lines.join("\n")} > ${log} 2>&1`]);
            const deadline = Date.now() + 60_000;
            let output = "";
            while (Date.now() < deadline) {
                output = run("docker", ["exec", LAPTOP, "cat", log], { allowFailure: true }).stdout;
                if (block.expected && matchOutput(block.expected.map((line) => toReal(config, line)), output, {})) break;
                await new Promise((wait) => setTimeout(wait, 500));
            }
            return { code: 0, output };
        }
        let approval = null;
        const child = laptopExec(script);
        const done = collect(child, (output) => {
            if (!block.options.has("approve-cli") || approval) return;
            // The address and the code can arrive in separate chunks, so act once both are there.
            const address = /(https:\/\/\S+\/cli\/approve)\s/.exec(output)?.[1];
            const code = /Type this code on that page: (\S+)\r?\n/.exec(output)?.[1];
            if (address && code) approval = approveCliSignIn(address, code).catch((error) => { child.kill(); throw error; });
        });
        const { code, output } = await done;
        if (block.options.has("approve-cli")) {
            if (!approval) throw new Error("nook auth login printed no approval address.");
            await approval;
        }
        const { shown, cwd, env } = splitState(output);
        if (cwd) state.laptopCwd = cwd;
        if (env) state.laptopEnv = env;
        // An app address the CLI printed is one the next commands reach, often without naming it.
        addLaptopHosts(shown);
        return { code, output: shown };
    }

    /**
     * Approves a CLI sign-in the way the owner does in a browser: sign in on the page the CLI printed, then type the
     * code it printed and approve. The only place that knows what the approval page looks like.
     */
    async function approveCliSignIn(address, code) {
        const jar = new CookieJar();
        const browse = async (url, { method = "GET", body, site = "none" } = {}) => {
            const cookie = jar.headerFor(url);
            const res = await http.request(url, {
                method,
                body,
                headers: {
                    Accept: "text/html",
                    "Sec-Fetch-Site": site,
                    "Sec-Fetch-Mode": "navigate",
                    "Sec-Fetch-Dest": "document",
                    ...(method === "POST" ? { Origin: new URL(url).origin, "Content-Type": "application/x-www-form-urlencoded" } : {}),
                    ...(cookie ? { Cookie: cookie } : {})
                }
            });
            jar.storeFrom(url, res.setCookies);
            return res;
        };
        const submit = (page, url, fill) => {
            const form = parseHtmlForm(page.text, url);
            if (!form) throw new Error(`No form on ${url}: HTTP ${page.status}`);
            const fields = new URLSearchParams();
            for (const input of form.inputs) fields.append(input.name, fill(input) ?? input.value ?? "");
            return { action: form.action, body: fields.toString() };
        };
        let url = address;
        let page = await browse(url);
        if (page.status === 303) {
            url = new URL(page.headers.location, url).toString();
            page = await browse(url, { site: "same-origin" });
            const { action, body } = submit(page, url, (input) => input.type === "password" ? config.owner.password : input.name === "login" ? config.owner.login : undefined);
            const signedIn = await browse(action, { method: "POST", body, site: "same-origin" });
            if (signedIn.status !== 303) throw new Error(`Signing in on the approval page answered HTTP ${signedIn.status}.`);
            url = new URL(signedIn.headers.location, action).toString();
            page = await browse(url, { site: "same-origin" });
        }
        const { action, body } = submit(page, url, (input) => input.name === "code" ? code : undefined);
        const approved = await browse(action, { method: "POST", body, site: "same-origin" });
        if (approved.status !== 200 || !approved.text.includes("CLI signed in")) {
            throw new Error(`Approving the CLI sign-in answered HTTP ${approved.status}.`);
        }
    }

    const operations = parsePage("docs/operations.md");
    const recovery = checkVolumeRecovery({ operations, http, origin: config.template.replace("{app}", "notes"), deploy, work, runServer, run, fillPlaceholders });
    let failed = 0;
    try {
        console.log("The check supplies local release URLs, TLS, a test owner and Traefik. Guest uploads are enabled for the restore checks.");
        console.log("The page creates and empties owner-password.txt. The test Compose file instead gives the server its bootstrap password from NOOK_OWNER_PASSWORD_SECRET.");
        delete process.env.NOOK_IMAGE;
        prepareRelease();
        assert.equal((await runServer("(exit 27) && true")).code, 27);
        for (const page of PAGES) {
            if (page === "docs/operations.md") state.serverCwd = deploy;
            const bindings = { version };
            for (const block of parsePage(page)) {
                const label = `${block.page}:${block.line}`;
                const first = block.script.split("\n")[0];
                if (block.where === "skip") {
                    results.push({ status: "skip" });
                    console.log(`[skip] ${label} ${first} (${block.reason})`);
                    continue;
                }
                const started = Date.now();
                let outcome;
                try {
                    const script = toReal(config, fillPlaceholders(block.script, bindings, label));
                    await recovery.before(block);
                    if (block.where === "server") outcome = await runServer(script);
                    else if (block.where === "laptop") outcome = await runLaptop(block, script);
                    else throw new Error(`Unknown place ${block.where}. Use server, laptop or skip.`);
                }
                catch (error) {
                    outcome = { code: -1, output: error instanceof Error ? error.message : String(error) };
                }
                const matched = block.expected ? matchOutput(block.expected.map((line) => toReal(config, line)), outcome.output, bindings) : bindings;
                const ok = outcome.code === 0 && matched !== null;
                const seconds = ((Date.now() - started) / 1000).toFixed(1);
                results.push({ status: ok ? "pass" : "fail" });
                console.log(`[${ok ? "pass" : "fail"}] ${label} ${block.where}: ${first}${block.script.includes("\n") ? " ..." : ""} (${seconds}s)`);
                if (ok) {
                    Object.assign(bindings, matched);
                    if (block.options.has("configure")) configureStack();
                    await recovery.after(block, bindings);
                    if (block.options.has("restore-check")) {
                        const again = await runLaptop(block, toReal(config, fillPlaceholders(block.script, bindings, label)));
                        assert.equal(again.code, 0);
                        assert.ok(matchOutput(block.expected.map(line => toReal(config, line)), again.output, bindings));
                    }
                    continue;
                }
                failed += 1;
                console.log(`       exit ${outcome.code}${block.expected ? `, expected:\n${block.expected.map((line) => `         | ${toReal(config, line)}`).join("\n")}` : ""}`);
                console.log(`       got:\n${outcome.output.trimEnd().split("\n").slice(-40).map((line) => `         | ${line}`).join("\n")}`);
                break;
            }
            if (failed) break;
        }
    }
    finally {
        if (options.keep) {
            console.log(`\nLeft running. Stop it with: docker rm -fv ${LAPTOP} ${REGISTRY} && ${composePrefix.replace(REPO, "./")} down -v`);
        }
        else {
            run("docker", ["rm", "-fv", LAPTOP, REGISTRY], { allowFailure: true });
            run("bash", ["-c", `${composePrefix} down -v --remove-orphans`], { allowFailure: true });
            const holds = run("docker", ["ps", "-aq", "--filter", `label=io.nook.restore.hold=${PROJECT}`]).stdout.trim().split(/\s+/).filter(Boolean);
            if (holds.length) run("docker", ["container", "rm", ...holds]);
            for (const label of [`io.nook.restore.project=${PROJECT}`, `com.docker.compose.project=${PROJECT}`]) {
                const volumes = run("docker", ["volume", "ls", "-q", "--filter", `label=${label}`]).stdout.trim().split(/\s+/).filter(Boolean);
                if (volumes.length) run("docker", ["volume", "rm", ...volumes]);
            }
            if (image) run("docker", ["image", "rm", image], { allowFailure: true });
            rmSync(work, { recursive: true, force: true });
            const left = leftovers();
            console.log(left.length ? `\nLeft behind after teardown: ${left.join(", ")}` : "\nTore down the stack and the laptop container; no container, network or volume is left.");
            if (left.length) failed += 1;
        }
    }
    const count = (status) => results.filter((result) => result.status === status).length;
    console.log(`Summary: ${count("pass")} passed, ${count("fail")} failed, ${count("skip")} skipped by design`);
    process.exit(failed ? 1 : 0);
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
});
