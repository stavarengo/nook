// Preloaded into every test process (`node --import ./tests/helpers/guard.ts`).
// It runs before any module under test loads, so the bindings those modules take
// at import time are already the guarded ones:
// - HOME points at a fresh temp dir and NOOK_* credentials are unset, so no
//   test can read or write the real ~/.nook of whoever runs it.
// - fetch and outbound sockets refuse anything but loopback, and any refused
//   attempt fails the process at exit, even when the code under test caught it.
// - Browser openers are recorded, never launched. `git` runs only inside the
//   temp dir.
import childProcess from "node:child_process";
import dns from "node:dns";
import { mkdtempSync, realpathSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { EventEmitter } from "node:events";
import { promisify } from "node:util";
import { join, resolve } from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";

export const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "nook-test-")));
process.env.HOME = join(tempRoot, "home");
process.env.USERPROFILE = process.env.HOME;
for (const key of Object.keys(process.env)) {
    if (key.startsWith("NOOK_")) delete process.env[key];
}
process.env.NO_COLOR = "1";

const loopbackHosts = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);
export function isLoopback(host: string | undefined): boolean {
    return host === undefined || loopbackHosts.has(host) || host.endsWith(".localhost");
}

/** Every blocked attempt, so one that the code under test swallows still fails the test file. */
export const blockedTargets: string[] = [];
export class BlockedNetworkError extends Error {
    constructor(target: string) {
        super(`Test guard blocked a network call to ${target}. Install a local stand-in with tests/helpers/fetch.ts.`);
        this.name = "BlockedNetworkError";
        blockedTargets.push(target);
    }
}
process.on("exit", () => {
    if (blockedTargets.length === 0) return;
    process.stderr.write(`Test guard blocked network calls to: ${blockedTargets.join(", ")}\n`);
    process.exitCode = 1;
});

const realFetch = globalThis.fetch;
export const guardedFetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!isLoopback(url.hostname)) throw new BlockedNetworkError(url.href);
    return realFetch(input, init);
};
globalThis.fetch = guardedFetch;

function hostOf(args: unknown[]): string | undefined {
    const [first, second] = args;
    if (typeof first === "object" && first !== null) {
        const options = first as { host?: string; path?: string };
        return options.path ? "localhost" : options.host;
    }
    return typeof second === "string" ? second : undefined;
}
const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(this: net.Socket, ...args: unknown[]) {
    const host = hostOf(args);
    if (!isLoopback(host)) throw new BlockedNetworkError(String(host));
    return (realConnect as (...a: unknown[]) => net.Socket).apply(this, args);
} as typeof net.Socket.prototype.connect;
const realTlsConnect = tls.connect;
(tls as { connect: unknown }).connect = (...args: unknown[]) => {
    const host = hostOf(args);
    if (!isLoopback(host)) throw new BlockedNetworkError(String(host));
    return (realTlsConnect as (...a: unknown[]) => tls.TLSSocket)(...args);
};
const realLookup = dns.lookup;
(dns as { lookup: unknown }).lookup = (hostname: string, ...rest: unknown[]) => {
    if (!isLoopback(hostname)) throw new BlockedNetworkError(hostname);
    return (realLookup as (...a: unknown[]) => void)(hostname, ...rest);
};

/** Every attempt to launch a browser, recorded instead of run. */
export const openedUrls: string[] = [];
const browserOpeners = new Set(["open", "xdg-open", "cmd", "cmd.exe", "start", "wslview", "explorer.exe", "rundll32"]);
const realExecFile = childProcess.execFile;
const realExecFileAsync = promisify(realExecFile);

const repositoryRoot = realpathSync(resolve(fileURLToPath(import.meta.url), "../../.."));

function checkExecFile(file: string, args: string[], cwd: string | undefined): "browser" | "run" {
    if (browserOpeners.has(file)) {
        openedUrls.push(args[args.length - 1] ?? "");
        return "browser";
    }
    if (file === "git") {
        const dir = resolve(cwd ?? process.cwd());
        // The repository itself is refused first, so the rule holds even when it was cloned under the temp dir.
        if (dir.startsWith(repositoryRoot) || (!dir.startsWith(tempRoot) && !dir.startsWith(realpathSync(tmpdir())))) {
            throw new Error(`Test guard blocked git in ${dir}; run scaffold tests inside a temp dir.`);
        }
    }
    return "run";
}

function guardedExecFile(file: string, ...rest: unknown[]) {
    const args = Array.isArray(rest[0]) ? (rest[0] as string[]) : [];
    const options = (Array.isArray(rest[0]) ? rest[1] : rest[0]) as { cwd?: string } | undefined;
    if (checkExecFile(file, args, typeof options === "object" ? options?.cwd : undefined) === "browser") {
        const callback = rest.find((value): value is (...a: unknown[]) => void => typeof value === "function");
        queueMicrotask(() => callback?.(null, "", ""));
        return new EventEmitter();
    }
    return (realExecFile as (...a: unknown[]) => childProcess.ChildProcess)(file, ...rest);
}
// `promisify(execFile)` resolves to { stdout, stderr } through this hook.
Object.defineProperty(guardedExecFile, promisify.custom, {
    value: async (file: string, args: string[] = [], options: { cwd?: string } = {}) => {
        if (checkExecFile(file, args, options.cwd) === "browser") return { stdout: "", stderr: "" };
        return realExecFileAsync(file, args, options);
    }
});
(childProcess as { execFile: unknown }).execFile = guardedExecFile;
syncBuiltinESMExports();
