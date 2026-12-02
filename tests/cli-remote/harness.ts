// Shared setup for the cli-remote tests.
//
// `dist/cli/args.js` captures `process.cwd()` as `root` when it loads, and the
// commands resolve `nook.json`, `.nook/` and build output against it. This
// module moves into a fresh temp dir first and only then loads the CLI, so no
// test file may import from `dist/` statically. Node runs each test file in its
// own process, so every file gets its own `root`.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { format } from "node:util";
import { tempRoot } from "../helpers/guard.ts";
import { installStandIn, jsonResponse, type RecordedRequest } from "../helpers/fetch.ts";

export const workDir: string = mkdtempSync(join(tempRoot, "cli-remote-"));
process.chdir(workDir);

const cli = await import("../../dist/cli.js");
const version = await import("../../dist/version.js");
export const NOOK_VERSION: string = version.NOOK_VERSION;

/**
 * Stand-in origins. Requests to them are answered in-process by the handler a
 * test installs, so nothing reaches the network. They model the contract the
 * CLI relies on, not the real server.
 */
export const API = "https://api.stand-in.invalid";
export const APP_URL = "https://app.stand-in.invalid";

export type CliRun = {
    /** Exit code the `bin/nook.js` process would end with. */
    exitCode: number;
    /** Raw bytes written with `process.stdout.write`, such as `storage get` without `--out`. */
    rawStdout: Buffer;
    requests: RecordedRequest[];
    stderr: string;
    stdout: string;
};

export type Route = (request: RecordedRequest) => Response | Promise<Response>;

/**
 * Run the CLI the way `bin/nook.js` does (`runCli(argv).catch(reportCliError)`),
 * with console output captured and fetch routed to `routes`, keyed by
 * `"METHOD https://origin/path"` (query string excluded). A request with no
 * route falls through to the network guard and fails.
 */
export async function runNook(argv: string[], routes: Record<string, Route> = {}): Promise<CliRun> {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const raw: Buffer[] = [];
    const original = { error: console.error, log: console.log, warn: console.warn };
    // The test runner reports to its parent through the real stdout stream, so
    // swap the `process.stdout` property rather than patching the stream's write.
    const stdoutDescriptor = Object.getOwnPropertyDescriptor(process, "stdout");
    if (!stdoutDescriptor) {
        throw new Error("process.stdout has no property descriptor to restore.");
    }
    const captureStream = { write: (chunk: string | Uint8Array) => { raw.push(Buffer.from(chunk)); return true; } };
    console.log = (...args: unknown[]) => { stdout.push(`${format(...args)}\n`); };
    console.error = (...args: unknown[]) => { stderr.push(`${format(...args)}\n`); };
    console.warn = console.error;
    Object.defineProperty(process, "stdout", { configurable: true, enumerable: stdoutDescriptor.enumerable, get: () => captureStream });
    const standIn = installStandIn((request) => routes[`${request.method} ${request.url.origin}${request.url.pathname}`]?.(request));
    try {
        await cli.runCli(argv).catch(cli.reportCliError);
    }
    finally {
        standIn.restore();
        console.log = original.log;
        console.error = original.error;
        console.warn = original.warn;
        Object.defineProperty(process, "stdout", stdoutDescriptor);
    }
    const exitCode = typeof process.exitCode === "number" ? process.exitCode : 0;
    process.exitCode = undefined;
    return { exitCode, rawStdout: Buffer.concat(raw), requests: standIn.requests, stderr: stderr.join(""), stdout: stdout.join("") };
}

export function json(body: unknown, status = 200): Route {
    return () => jsonResponse(body, { status });
}

export const credentialsPath: string = join(homedir(), ".nook/credentials.json");

/** Save the owner tokens `auth login` would have stored, keyed by API origin. Pass `{}` to sign out. */
export function writeSignInFile(tokens: Record<string, string>): void {
    const profiles = Object.fromEntries(Object.entries(tokens).map(([api, token]) => [api, { api, token, updatedAt: "2026-01-01T00:00:00.000Z" }]));
    mkdirSync(dirname(credentialsPath), { recursive: true });
    writeFileSync(credentialsPath, `${JSON.stringify({ profiles }, null, 2)}\n`);
}

/** Write files under `dir`, creating parent directories. */
export function writeFiles(dir: string, files: Record<string, string>): void {
    for (const [path, contents] of Object.entries(files)) {
        const target = join(dir, path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, contents);
    }
}

/** The smallest app that builds for both targets. */
export const fixtureApp: Record<string, string> = {
    "client/index.tsx": "export function App() {\n  return <main className=\"p-4\">Fixture</main>;\n}\n",
    "server/index.ts": "import { app } from \"nook/server\";\n\nexport default app({\n  name: \"Fixture\",\n  schema: {},\n  queries: {},\n  mutations: {}\n});\n"
};

let appCount = 0;
/** A fresh fixture app directory under the work dir, plus any extra files. */
export function makeApp(extra: Record<string, string> = {}): string {
    appCount += 1;
    const dir = join(workDir, `app-${appCount}`);
    writeFiles(dir, { ...fixtureApp, ...extra });
    return dir;
}

/** Set the app id in nook.json, or remove the binding when appId is omitted. */
export function setAppBinding(appId?: string, dir: string = workDir): void {
    const bindingPath = join(dir, "nook.json");
    rmSync(bindingPath, { force: true });
    if (appId !== undefined) {
        writeFileSync(bindingPath, `${JSON.stringify({ appId })}\n`);
    }
}

export function authorization(request: RecordedRequest): string | null {
    return request.headers.get("authorization");
}

/** `METHOD url` for each recorded request, in order. */
export function requestLines(requests: RecordedRequest[]): string[] {
    return requests.map((request) => `${request.method} ${request.url.href}`);
}
