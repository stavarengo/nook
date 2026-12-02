// Spawns the real `nook serve` and `nook admin`, and talks HTTP to the server with any Host header.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempRoot } from "../helpers/guard.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const guardPath = join(root, "tests/helpers/guard.ts");
const preloadPath = join(root, "tests/platform/env-preload.ts");
const binPath = join(root, "bin/nook.js");

export const PUBLIC_URL = "https://nook.example.test";
export const APP_URL_TEMPLATE = "https://{app}-nook.example.test";
export const OWNER_PASSWORD = "correct horse battery staple";

export function makeTempDir(prefix = "platform-"): string {
    return mkdtempSync(join(tempRoot, prefix));
}

export function passwordFile(dir: string, password = OWNER_PASSWORD): string {
    const path = join(dir, `password-${Math.random().toString(36).slice(2)}`);
    writeFileSync(path, `${password}\n`, { mode: 0o600 });
    return path;
}

/** Settings for a server on a fresh data directory, with an OS-chosen port. */
export function serveEnv(dataDir: string, extra: Record<string, string> = {}): Record<string, string> {
    return { NOOK_PUBLIC_URL: PUBLIC_URL, NOOK_APP_URL_TEMPLATE: APP_URL_TEMPLATE, NOOK_DATA_DIR: dataDir, NOOK_PORT: "0", ...extra };
}

export type Exit = { code: number | null; signal: NodeJS.Signals | null };

export type NookProcess = {
    child: ChildProcess;
    stdout(): string;
    stderr(): string;
    exited: Promise<Exit>;
};

/** Runs `nook <args>` with `env` restored after the guard, so NOOK_* settings reach the program. */
export function spawnNook(args: string[], env: Record<string, string>, options: { envDumpPath?: string; cwd?: string } = {}): NookProcess {
    const child = spawn(process.execPath, ["--import", guardPath, "--import", preloadPath, binPath, ...args], {
        cwd: options.cwd ?? makeTempDir("cwd-"),
        env: { ...process.env, PLATFORM_TEST_ENV: JSON.stringify(env), ...(options.envDumpPath ? { PLATFORM_TEST_ENV_DUMP: options.envDumpPath } : {}) },
        stdio: ["pipe", "pipe", "pipe"]
    });
    child.stdin!.end();
    let stdout = "";
    let stderr = "";
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    const exited = new Promise<Exit>((resolve) => child.on("close", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
    }));
    return { child, stdout: () => stdout, stderr: () => stderr, exited };
}

/** Runs a command to completion. */
export async function runNook(args: string[], env: Record<string, string> = {}, options: { cwd?: string } = {}): Promise<Exit & { stdout: string; stderr: string }> {
    const run = spawnNook(args, env, options);
    const exit = await run.exited;
    return { ...exit, stdout: run.stdout(), stderr: run.stderr() };
}

export type LogLine = Record<string, unknown> & { msg: string };

export function logLines(stdout: string): LogLine[] {
    return stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as LogLine);
}

export type RunningServe = NookProcess & { port: number; listening: LogLine };

/** Starts `nook serve` and resolves once it logs that it is listening. */
export async function startServe(env: Record<string, string>, options: { envDumpPath?: string } = {}): Promise<RunningServe> {
    const run = spawnNook(["serve"], env, options);
    const listening = await new Promise<LogLine>((resolve, reject) => {
        const check = () => {
            const line = logLines(run.stdout()).find((entry) => entry.msg === "nook server listening");
            if (line) {
                run.child.stdout!.off("data", check);
                resolve(line);
            }
        };
        run.child.stdout!.on("data", check);
        void run.exited.then((exit) => reject(new Error(`nook serve exited before listening (${JSON.stringify(exit)}):\n${run.stdout()}\n${run.stderr()}`)));
    });
    return { ...run, port: listening.port as number, listening };
}

export async function stopServe(run: NookProcess, signal: NodeJS.Signals = "SIGTERM"): Promise<Exit> {
    run.child.kill(signal);
    return run.exited;
}

export type HttpResult = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

/** One HTTP request to 127.0.0.1:`port` with the Host header set to `host`. */
export function http(port: number, host: string, path: string, options: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {}): Promise<HttpResult> {
    return new Promise((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port, path, method: options.method ?? "GET", headers: { host, ...options.headers }, agent: false }, (res) => {
            let body = "";
            res.setEncoding("utf8").on("data", (chunk: string) => { body += chunk; });
            res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
        });
        req.on("error", reject);
        req.end(options.body);
    });
}

export async function waitFor<T>(probe: () => T | undefined | null | false, timeoutMs = 5000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const value = probe();
        if (value) {
            return value;
        }
        if (Date.now() > deadline) {
            throw new Error("Timed out waiting for a condition.");
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
}
