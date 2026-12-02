import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { format } from "node:util";
import { tempRoot } from "../helpers/guard.ts";
import { installStandIn, jsonResponse, type RecordedRequest } from "../helpers/fetch.ts";

export const rebuildRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");
const guardPath = join(rebuildRoot, "tests/helpers/guard.ts");
const binPath = join(rebuildRoot, "bin/nook.js");

// The command name from dist/command.js.
export const CLI = "nook";

export const USAGE = `nook

Usage:
  nook --version
  nook new [name] [--template todo] [--no-git]
  nook create [name] [--template todo] [--no-git]
  nook init [--template todo] [--no-git]   # create the app in the current directory
  nook dev [app-dir] [--port 3000] [--host 127.0.0.1]
  nook build [app-dir] [--out .nook/artifacts/app.json] [--json]
  nook deploy [app-dir] [--api <url>] [--delete-table TABLE=COUNT] [--json]
  nook apps list [--api <url>] [--json]
  nook apps archive <app-id> [--api <url>] [--json]
  nook apps restore <app-id> [--api <url>] [--json]
  nook apps terminate <app-id> --yes [--api <url>] [--json]
  nook auth login [--api <url>] [--json]
  nook auth status [--api <url>] [--json]
  nook auth logout [--api <url>]
  nook token create --name <name> [--personal] [--api <url>] [--json]
  nook token list [--api <url>] [--json]
  nook token revoke <token-id> [--api <url>]
  nook domains add <hostname> [--api <url>] [--json]
  nook domains list [--api <url>] [--json]
  nook domains remove <hostname> [--api <url>] [--json]
  nook inspect [app-id-or-url] [--port 3000] [--api <url>] [--usage] [--json]
  nook run-many [app-dir] [--count 20] [--base-port 4000]
  nook auth as <name>
  nook auth reset
  nook db list [app-id-or-url] [--port 3000]
  nook db dump [app-id-or-url] [--port 3000]
  nook db export [app-id-or-url] [--port 3000] [--out <file>]
  nook logs [app-id-or-url] [--port 3000]
  nook storage list [app-id-or-url] [--prefix <key-prefix>] [--port 3000] [--json]
  nook storage get <key> [app-id-or-url] [--out <file>] [--port 3000] [--json]
  nook storage put <file> [app-id-or-url] [--public] [--content-type <type>] [--port 3000] [--json]
  nook storage delete <key> [app-id-or-url] [--port 3000] [--json]
  nook docs [page]   # print a documentation page; with no page, list them
  nook check-proxy [--api <url>] [--json]   # check that your proxy passes the server's security headers through

On the server, inside its container:
  nook serve   # run the server; nook serve --help lists its settings
  nook admin <command>   # accounts and tokens; nook admin --help lists the commands
`;
/** What `usage()` puts on stdout: the text plus console.log's newline. */
export const USAGE_OUTPUT = `${USAGE}\n`;

export function makeTempDir(prefix = "cli-base-"): string {
    return mkdtempSync(join(tempRoot, prefix));
}

/** Git must not read the config of whoever runs the tests, so children get a blank one. */
export function hermeticGitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(base)) {
        if (!key.startsWith("GIT_CONFIG_")) env[key] = value;
    }
    return { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
}

export type CliRun = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };

/** Runs `bin/nook.js` in a guarded child process. stdin is an empty pipe, so nothing can prompt. */
export function runNook(args: string[], options: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    entry?: string;
    timeoutMs?: number;
    onStdout?: (stdout: string, kill: (signal: NodeJS.Signals) => void) => void;
}): Promise<CliRun> {
    const child = spawn(process.execPath, ["--import", guardPath, options.entry ?? binPath, ...args], {
        cwd: options.cwd,
        env: options.env ?? hermeticGitEnv(),
        stdio: ["pipe", "pipe", "pipe"]
    });
    child.stdin.end();
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
        options.onStdout?.(stdout, (signal) => child.kill(signal));
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs ?? 30_000);
    return new Promise((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code, signal) => {
            clearTimeout(timer);
            resolve({ code, signal, stdout, stderr });
        });
    });
}

export type Captured = { stdout: string; stderr: string; exitCode: typeof process.exitCode };

/**
 * Captures console output of an in-process call and restores `process.exitCode`,
 * which the CLI's error reporters set to 1 and would otherwise fail the test file.
 */
export async function capture(body: () => unknown): Promise<Captured & { error?: unknown }> {
    const original = { log: console.log, error: console.error, warn: console.warn };
    const exitCodeBefore = process.exitCode;
    let stdout = "";
    let stderr = "";
    console.log = (...args: unknown[]) => { stdout += `${format(...args)}\n`; };
    console.error = (...args: unknown[]) => { stderr += `${format(...args)}\n`; };
    console.warn = console.error;
    let error: unknown;
    let failed = false;
    try {
        await body();
    }
    catch (caught) {
        error = caught;
        failed = true;
    }
    finally {
        Object.assign(console, original);
    }
    const exitCode = process.exitCode;
    process.exitCode = exitCodeBefore;
    return failed ? { stdout, stderr, exitCode, error } : { stdout, stderr, exitCode };
}

/** Renders a template file the way `nook new` documents its placeholders. */
export function renderedTemplate(path: string, title: string): string {
    return readFileSync(join(rebuildRoot, "templates/todo", path), "utf8")
        .replaceAll("{{APP_TITLE}}", title)
        .replaceAll("{{APP_TITLE_JSON}}", JSON.stringify(title))
        .replaceAll("{{NOOK_CLI_COMMAND}}", CLI);
}

export type Route = (request: RecordedRequest) => Response | Promise<Response>;

/**
 * Local stand-in for the control API at `origin`, built from the requests the
 * CLI sends and the response fields it reads. It is not the real server.
 * Unrouted requests to the origin get a 418 so a test sees them fail.
 */
export function standInControlApi(origin: string, routes: Record<string, Route>): {
    requests: RecordedRequest[];
    restore: () => void;
} {
    return installStandIn((request) => {
        if (request.url.origin !== new URL(origin).origin) return undefined;
        const route = routes[`${request.method} ${request.url.pathname}`];
        return route ? route(request) : jsonResponse({ error: `stand-in: no route for ${request.method} ${request.url.pathname}` }, { status: 418 });
    });
}
