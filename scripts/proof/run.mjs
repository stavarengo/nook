#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PROOF_DIR = fileURLToPath(new URL(".", import.meta.url));
const REPO_ROOT = resolve(PROOF_DIR, "../..");
const DOCKERFILE_PATH = join(PROOF_DIR, "Dockerfile");
const CONTAINER_RUNNER_PATH = join(PROOF_DIR, "container-runner.mjs");
const DEFAULT_FLOW_PATH = join(PROOF_DIR, "flow.mjs");
const DEFAULT_IMAGE = "nook-browser-proof:local";

function usage() {
    console.log(`Usage: node scripts/proof/run.mjs [--env-file <path>] [--flow <path>] [--out <dir>] [options]

Runs a scripted headless Chromium flow inside Docker against an already running Nook stack
(started with \`node scripts/e2e.mjs --env-file <path> --keep\`) and saves desktop and phone
PNG screenshots and H.264 MP4 videos.

Options:
  --env-file <path>   Local env file (default: NOOK_E2E_ENV_FILE or tmp/e2e.env)
  --flow <path>       Flow script to execute (default: scripts/proof/flow.mjs)
  --out <dir>         Output directory for screenshots and videos (default: tmp/proof)
  --project <name>    Compose project prefix (default: COMPOSE_PROJECT_NAME or nook-e2e)
  --base-url <url>    Override target base URL (default: NOOK_PUBLIC_URL from env file)
  --host <hostname>   Extra hostname to route to Traefik inside the container (repeatable)
  --app-slug <slug>   App slug expanded via NOOK_APP_URL_TEMPLATE and routed to Traefik (repeatable)
  --image <name>      Browser runner Docker image tag (default: ${DEFAULT_IMAGE})
  --rebuild           Force rebuild of the browser runner Docker image
  --timeout <ms>      Per-action timeout in milliseconds (default: 15000)
  --dwell <ms>        Pause after each step for video legibility (default: 450)
  --help              Show this help`);
}

function parseCliArgs(argv) {
    const options = {
        envFile: process.env.NOOK_E2E_ENV_FILE || "tmp/e2e.env",
        flow: DEFAULT_FLOW_PATH,
        out: "tmp/proof",
        project: null,
        baseUrl: null,
        hosts: [],
        appSlugs: [],
        image: process.env.NOOK_PROOF_IMAGE || DEFAULT_IMAGE,
        rebuild: false,
        timeoutMs: 15_000,
        stepDwellMs: 450
    };

    const readValue = (flag, index) => {
        const value = argv[index + 1];
        if (!value) {
            throw new Error(`${flag} requires a value.`);
        }
        return value;
    };

    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === "--help" || arg === "-h") {
            usage();
            process.exit(0);
        }
        if (arg === "--rebuild") {
            options.rebuild = true;
            continue;
        }
        if (arg === "--env-file") {
            options.envFile = readValue(arg, index);
            index += 1;
            continue;
        }
        if (arg.startsWith("--env-file=")) {
            options.envFile = arg.slice("--env-file=".length);
            continue;
        }
        if (arg === "--flow") {
            options.flow = readValue(arg, index);
            index += 1;
            continue;
        }
        if (arg.startsWith("--flow=")) {
            options.flow = arg.slice("--flow=".length);
            continue;
        }
        if (arg === "--out") {
            options.out = readValue(arg, index);
            index += 1;
            continue;
        }
        if (arg.startsWith("--out=")) {
            options.out = arg.slice("--out=".length);
            continue;
        }
        if (arg === "--project") {
            options.project = readValue(arg, index);
            index += 1;
            continue;
        }
        if (arg.startsWith("--project=")) {
            options.project = arg.slice("--project=".length);
            continue;
        }
        if (arg === "--base-url") {
            options.baseUrl = readValue(arg, index);
            index += 1;
            continue;
        }
        if (arg.startsWith("--base-url=")) {
            options.baseUrl = arg.slice("--base-url=".length);
            continue;
        }
        if (arg === "--host") {
            options.hosts.push(readValue(arg, index));
            index += 1;
            continue;
        }
        if (arg.startsWith("--host=")) {
            options.hosts.push(arg.slice("--host=".length));
            continue;
        }
        if (arg === "--app-slug") {
            options.appSlugs.push(readValue(arg, index));
            index += 1;
            continue;
        }
        if (arg.startsWith("--app-slug=")) {
            options.appSlugs.push(arg.slice("--app-slug=".length));
            continue;
        }
        if (arg === "--image") {
            options.image = readValue(arg, index);
            index += 1;
            continue;
        }
        if (arg.startsWith("--image=")) {
            options.image = arg.slice("--image=".length);
            continue;
        }
        if (arg === "--timeout") {
            options.timeoutMs = Number(readValue(arg, index));
            index += 1;
            continue;
        }
        if (arg.startsWith("--timeout=")) {
            options.timeoutMs = Number(arg.slice("--timeout=".length));
            continue;
        }
        if (arg === "--dwell") {
            options.stepDwellMs = Number(readValue(arg, index));
            index += 1;
            continue;
        }
        if (arg.startsWith("--dwell=")) {
            options.stepDwellMs = Number(arg.slice("--dwell=".length));
            continue;
        }
        throw new Error(`Unknown option: ${arg}`);
    }

    if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
        throw new Error(`Invalid --timeout value: ${options.timeoutMs}`);
    }
    if (!Number.isFinite(options.stepDwellMs) || options.stepDwellMs < 0) {
        throw new Error(`Invalid --dwell value: ${options.stepDwellMs}`);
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

function runCommand(command, args, { allowFailure = false, inheritStdio = false } = {}) {
    const result = spawnSync(command, args, {
        cwd: REPO_ROOT,
        stdio: inheritStdio ? "inherit" : "pipe",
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

function loadConfig(cliOptions) {
    const envFilePath = resolve(REPO_ROOT, cliOptions.envFile);
    if (!existsSync(envFilePath)) {
        throw new Error(`Missing env file at ${envFilePath}. Copy deploy/.env.local.example to ${cliOptions.envFile} and fill in your local TLS cert paths and hostnames.`);
    }
    const fileEnv = parseEnvFile(envFilePath);
    const get = (key, fallback) => process.env[key] ?? fileEnv[key] ?? fallback;

    for (const key of ["NOOK_PUBLIC_URL", "NOOK_APP_URL_TEMPLATE", "NOOK_TLS_CA_FILE"]) {
        if (!get(key)) {
            throw new Error(`${key} must be set in ${envFilePath}.`);
        }
    }

    const publicUrl = new URL(get("NOOK_PUBLIC_URL")).origin;
    const baseUrl = new URL(cliOptions.baseUrl || publicUrl).origin;
    const signInUrl = new URL(get("NOOK_SIGN_IN_URL", publicUrl)).origin;
    const apiUrl = new URL(get("NOOK_CONTROL_API_URL", publicUrl)).origin;
    const appUrlTemplate = get("NOOK_APP_URL_TEMPLATE");
    const platformHost = get("NOOK_PLATFORM_HOST", new URL(publicUrl).hostname);
    const project = cliOptions.project || get("COMPOSE_PROJECT_NAME", "nook-e2e");
    const caFile = get("NOOK_TLS_CA_FILE");
    if (!existsSync(caFile)) {
        throw new Error(`NOOK_TLS_CA_FILE points to a missing file: ${caFile}`);
    }

    const flowPath = resolve(REPO_ROOT, cliOptions.flow);
    if (!existsSync(flowPath)) {
        throw new Error(`Flow script not found: ${flowPath}`);
    }

    const outDir = resolve(REPO_ROOT, cliOptions.out);

    return {
        envFilePath,
        flowPath,
        outDir,
        project,
        proxyNetwork: `${project}_proxy`,
        publicUrl,
        baseUrl,
        signInUrl,
        apiUrl,
        appUrlTemplate,
        platformHost,
        ownerLogin: get("NOOK_OWNER_LOGIN", ""),
        ownerPassword: get("NOOK_OWNER_PASSWORD_SECRET", ""),
        caFile,
        image: cliOptions.image,
        rebuild: cliOptions.rebuild,
        timeoutMs: cliOptions.timeoutMs,
        stepDwellMs: cliOptions.stepDwellMs,
        extraHosts: cliOptions.hosts,
        appSlugs: cliOptions.appSlugs
    };
}

function ensureFfmpeg() {
    const check = runCommand("ffmpeg", ["-version"], { allowFailure: true });
    if (check.status !== 0) {
        throw new Error("ffmpeg is required on the host to transcode browser videos to H.264 MP4.");
    }
}

function findTraefikIp(config) {
    const ps = runCommand("docker", [
        "ps",
        "--filter", `label=com.docker.compose.project=${config.project}`,
        "--filter", "label=com.docker.compose.service=traefik",
        "--format", "{{.ID}}"
    ]);
    const containerId = ps.stdout.trim().split(/\r?\n/)[0];
    if (!containerId) {
        throw new Error(`No running Traefik container found for compose project "${config.project}". Start the stack first with: node scripts/e2e.mjs --env-file ${config.envFilePath} --keep`);
    }
    const inspect = runCommand("docker", [
        "inspect",
        "--format", `{{(index .NetworkSettings.Networks "${config.proxyNetwork}").IPAddress}}`,
        containerId
    ]);
    const ip = inspect.stdout.trim();
    if (!ip) {
        throw new Error(`Could not determine Traefik IP on network ${config.proxyNetwork}.`);
    }
    return ip;
}

function ensureBrowserImage(config) {
    const dockerfileHash = createHash("sha256").update(readFileSync(DOCKERFILE_PATH)).digest("hex").slice(0, 12);
    if (!config.rebuild) {
        const inspect = runCommand("docker", [
            "image", "inspect",
            "--format", "{{index .Config.Labels \"nook.proof.hash\"}}",
            config.image
        ], { allowFailure: true });
        if (inspect.status === 0 && inspect.stdout.trim() === dockerfileHash) {
            return;
        }
    }
    console.log(`Building browser proof image ${config.image}...`);
    runCommand("docker", [
        "build",
        "--label", `nook.proof.hash=${dockerfileHash}`,
        "-t", config.image,
        "-f", DOCKERFILE_PATH,
        PROOF_DIR
    ], { inheritStdio: true });
}

async function readFlowHostDeclarations(flowPath) {
    const mod = await import(pathToFileURL(flowPath).href);
    const hosts = Array.isArray(mod.hosts) ? mod.hosts.map(String) : [];
    const appSlugs = Array.isArray(mod.appSlugs) ? mod.appSlugs.map(String) : [];
    return { hosts, appSlugs };
}

function collectRoutedHosts(config, flowDecls) {
    const hosts = new Set([
        config.platformHost,
        new URL(config.publicUrl).hostname,
        new URL(config.baseUrl).hostname,
        new URL(config.signInUrl).hostname,
        new URL(config.apiUrl).hostname
    ]);
    for (const host of [...config.extraHosts, ...flowDecls.hosts]) {
        const cleaned = host.trim();
        if (cleaned) {
            hosts.add(cleaned);
        }
    }
    for (const slug of [...config.appSlugs, ...flowDecls.appSlugs]) {
        const cleaned = slug.trim();
        if (cleaned) {
            hosts.add(new URL(config.appUrlTemplate.replace("{app}", cleaned)).hostname);
        }
    }
    return [...hosts];
}

function transcodeToMp4(inputWebm, outputMp4) {
    runCommand("ffmpeg", [
        "-y",
        "-i", inputWebm,
        "-c:v", "libx264",
        "-pix_fmt", "yuv420p",
        "-movflags", "+faststart",
        "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
        "-an",
        outputMp4
    ]);
}

function publishArtifacts(stagingOutDir, targetOutDir) {
    const reportPath = join(stagingOutDir, "report.json");
    const report = JSON.parse(readFileSync(reportPath, "utf8"));

    mkdirSync(targetOutDir, { recursive: true });
    for (const entry of report.viewports) {
        const viewportName = entry.viewport.name;
        const srcDir = join(stagingOutDir, viewportName);
        const dstDir = join(targetOutDir, viewportName);
        rmSync(dstDir, { recursive: true, force: true });
        mkdirSync(dstDir, { recursive: true });

        for (const file of readdirSync(srcDir)) {
            if (file.endsWith(".png")) {
                copyFileSync(join(srcDir, file), join(dstDir, file));
            }
        }
        const webmPath = join(srcDir, entry.video);
        const mp4Path = join(dstDir, "video.mp4");
        transcodeToMp4(webmPath, mp4Path);
        entry.video = "video.mp4";
    }

    writeFileSync(join(targetOutDir, "report.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
    return report;
}

async function main() {
    const cliOptions = parseCliArgs(process.argv.slice(2));
    const config = loadConfig(cliOptions);
    ensureFfmpeg();
    const proxyIp = findTraefikIp(config);
    const flowDecls = await readFlowHostDeclarations(config.flowPath);
    const routedHosts = collectRoutedHosts(config, flowDecls);

    ensureBrowserImage(config);

    const stagingDir = mkdtempSync(join(tmpdir(), "nook-proof-"));
    const containerName = `${config.project}-proof-${randomBytes(4).toString("hex")}`;
    let containerCreated = false;

    const cleanupContainer = () => {
        if (containerCreated) {
            runCommand("docker", ["rm", "-f", containerName], { allowFailure: true });
            containerCreated = false;
        }
    };

    const onSignal = (signal) => {
        cleanupContainer();
        rmSync(stagingDir, { recursive: true, force: true });
        process.exit(signal === "SIGINT" ? 130 : 143);
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);

    try {
        const runnerConfig = {
            baseUrl: config.baseUrl,
            signInUrl: config.signInUrl,
            appUrlTemplate: config.appUrlTemplate,
            ownerLogin: config.ownerLogin,
            ownerPassword: config.ownerPassword,
            caPath: "/work/ca.crt",
            flowPath: "/work/flow.mjs",
            outDir: "/work/out",
            timeoutMs: config.timeoutMs,
            stepDwellMs: config.stepDwellMs
        };
        const configJsonPath = join(stagingDir, "config.json");
        writeFileSync(configJsonPath, JSON.stringify(runnerConfig, null, 2), "utf8");

        const createArgs = [
            "create",
            "--name", containerName,
            "--network", config.proxyNetwork,
            "-e", "NODE_EXTRA_CA_CERTS=/work/ca.crt"
        ];
        for (const host of routedHosts) {
            createArgs.push("--add-host", `${host}:${proxyIp}`);
        }
        createArgs.push(config.image, "node", "/runner/runner.mjs");

        runCommand("docker", createArgs);
        containerCreated = true;

        runCommand("docker", ["cp", config.caFile, `${containerName}:/work/ca.crt`]);
        runCommand("docker", ["cp", CONTAINER_RUNNER_PATH, `${containerName}:/runner/runner.mjs`]);
        runCommand("docker", ["cp", config.flowPath, `${containerName}:/work/flow.mjs`]);
        runCommand("docker", ["cp", configJsonPath, `${containerName}:/work/config.json`]);

        const runResult = runCommand("docker", ["start", "-a", containerName], { allowFailure: true, inheritStdio: true });
        if (runResult.status !== 0) {
            process.exitCode = runResult.status;
            return;
        }

        const stagingOutDir = join(stagingDir, "out");
        mkdirSync(stagingOutDir, { recursive: true });
        runCommand("docker", ["cp", `${containerName}:/work/out/.`, stagingOutDir]);

        cleanupContainer();

        const report = publishArtifacts(stagingOutDir, config.outDir);
        const totalScreenshots = report.viewports.reduce(
            (sum, vp) => sum + vp.steps.reduce((s, step) => s + step.screenshots.length, 0),
            0
        );
        console.log(`\nProof saved to ${config.outDir}: ${totalScreenshots} PNG screenshots and ${report.viewports.length} H.264 MP4 videos.`);
    }
    finally {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
        cleanupContainer();
        rmSync(stagingDir, { recursive: true, force: true });
    }
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
});
