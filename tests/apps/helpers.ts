// Real `nook serve` processes, the real CLI pointed at them, and a client that talks to an app
// the way a browser behind the TLS proxy does: plain HTTP to the server, https in Origin.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { PUBLIC_URL, logLines, makeTempDir, passwordFile, serveEnv, type Exit, type LogLine } from "../platform/helpers.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const preloads = ["tests/helpers/guard.ts", "tests/platform/env-preload.ts", "tests/apps/route-preload.ts"].flatMap((path) => ["--import", join(root, path)]);
const binPath = join(root, "bin/nook.js");

export { PUBLIC_URL, makeTempDir };
export const API = PUBLIC_URL;

export type Running = {
    port: number;
    pid: number;
    stdout(): string;
    stderr(): string;
    exited: Promise<Exit>;
    kill(signal?: NodeJS.Signals): Promise<Exit>;
    logs(): LogLine[];
};

function spawnNode(args: string[], env: Record<string, string>, cwd: string) {
    const child = spawn(process.execPath, [...preloads, ...args], {
        cwd,
        env: { ...process.env, PLATFORM_TEST_ENV: JSON.stringify(env), APPS_TEST_PORT: env.APPS_TEST_PORT ?? "" },
        stdio: ["pipe", "pipe", "pipe"]
    });
    child.stdin.end();
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    const exited = new Promise<Exit>((resolve) => child.on("close", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
    }));
    return { child, exited, stdout: () => stdout, stderr: () => stderr };
}

/** Starts `nook serve`, or `script` in its place, on `dataDir`, and resolves once it listens. */
export async function startServer(dataDir: string, options: { script?: string; env?: Record<string, string> } = {}): Promise<Running> {
    const env = serveEnv(dataDir, { NOOK_OWNER_LOGIN: "robin", NOOK_OWNER_PASSWORD_FILE: passwordFile(makeTempDir("password-")), ...options.env });
    const run = spawnNode(options.script ? [join(root, options.script)] : [binPath, "serve"], env, makeTempDir("serve-cwd-"));
    const listening = await new Promise<LogLine>((resolve, reject) => {
        const check = () => {
            const line = logLines(run.stdout()).find((entry) => entry.msg === "nook server listening");
            if (line) {
                run.child.stdout.off("data", check);
                resolve(line);
            }
        };
        run.child.stdout.on("data", check);
        void run.exited.then((exit) => reject(new Error(`The server exited before listening (${JSON.stringify(exit)}):\n${run.stdout()}\n${run.stderr()}`)));
    });
    return {
        port: listening.port as number,
        pid: run.child.pid!,
        stdout: run.stdout,
        stderr: run.stderr,
        exited: run.exited,
        logs: () => logLines(run.stdout()),
        kill(signal = "SIGTERM") {
            run.child.kill(signal);
            return run.exited;
        }
    };
}

export type CliResult = Exit & { stdout: string; stderr: string };

/** Runs the real CLI against the server on `port`, with `token` as NOOK_TOKEN for the API origin. */
export async function nook(args: string[], options: { port: number; token?: string; cwd?: string }): Promise<CliResult> {
    const env: Record<string, string> = { APPS_TEST_PORT: String(options.port) };
    if (options.token) {
        env.NOOK_TOKEN = options.token;
        env.NOOK_TOKEN_API = API;
    }
    const run = spawnNode([binPath, ...args], env, options.cwd ?? makeTempDir("cli-cwd-"));
    const exit = await run.exited;
    return { ...exit, stdout: run.stdout(), stderr: run.stderr() };
}

/** A fresh owner token from `nook admin token create`. */
export async function adminToken(dataDir: string, port: number, options: { login?: string; app?: string } = {}): Promise<string> {
    const args = ["admin", "token", "create", "--login", options.login ?? "robin", "--name", `test-${Math.random().toString(36).slice(2)}`, "--json", "--data-dir", dataDir];
    if (options.app === undefined) args.push("--personal");
    else args.push("--app", options.app);
    const run = await nook(args, { port });
    if (run.code !== 0) {
        throw new Error(`nook admin token create failed:\n${run.stdout}\n${run.stderr}`);
    }
    return (JSON.parse(run.stdout) as { token: string }).token;
}

export function writeFiles(dir: string, files: Record<string, string>): string {
    for (const [path, contents] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), contents);
    }
    return dir;
}

export const client = "export function App() {\n  return <main>App</main>;\n}\n";

/** An app with a notes table, a slow action and a mutation that leaves a database call un-awaited. */
export function notesServer({ name = "Notes", extra = "" }: { name?: string; extra?: string } = {}): string {
    return `import { action, app, endpoint, mutation, query, string, table } from "nook/server";

export default app({
  name: ${JSON.stringify(name)},
  schema: { notes: table({ text: string() })${extra ? `, ${extra}` : ""} },
  queries: {
    list: query(async (ctx) => (await ctx.db.notes.withIndex("by_creation").collect()).map((note) => note.text)),
    secret: query(async (ctx) => ctx.env.SECRET ?? null)
  },
  mutations: {
    add: mutation(async (ctx, text: string) => {
      await ctx.db.notes.insert({ text });
      ctx.log.info("added a note");
      return text;
    }),
    addLate: mutation(async (ctx, text: string) => {
      const late = async () => {
        for (let i = 0; i < 2000; i += 1) {
          await null;
        }
        await ctx.db.notes.insert({ text });
      };
      void late();
      return "returned";
    })
  },
  actions: {
    slow: action(async (ctx, ms: number) => {
      const end = Date.now() + ms;
      let spins = 0;
      for (let now = Date.now(); now < end; now = Date.now()) {
        spins += 1;
      }
      return spins > 0;
    })
  },
  endpoints: {
    broken: endpoint({ method: "GET", path: "/api/broken" }, async () => {
      throw new Error("endpoint exploded");
    })
  }
});
`;
}

export function tasksServer(): string {
    return `import { app, mutation, query, string, table } from "nook/server";

export default app({
  name: "Tasks",
  schema: { tasks: table({ title: string() }) },
  queries: {
    list: query(async (ctx) => (await ctx.db.tasks.withIndex("by_creation").collect()).map((task) => task.title))
  },
  mutations: {
    add: mutation(async (ctx, title: string) => {
      await ctx.db.tasks.insert({ title });
      return title;
    })
  }
});
`;
}

export function makeApp(server: string, extra: Record<string, string> = {}): string {
    return writeFiles(makeTempDir("app-"), { "client/index.tsx": client, "server/index.ts": server, ...extra });
}

export type Deployed = { appId: string; url: string; slug: string; status: string; artifactHash: string };

export async function deploy(appDir: string, options: { port: number; token: string; args?: string[] }): Promise<Deployed> {
    const run = await nook(["deploy", appDir, "--api", API, "--json", ...(options.args ?? [])], { port: options.port, token: options.token, cwd: appDir });
    if (run.code !== 0) {
        throw new Error(`nook deploy failed (${run.code}):\n${run.stdout}\n${run.stderr}`);
    }
    return JSON.parse(run.stdout) as Deployed;
}

export type HttpResult = { status: number; headers: Record<string, string | string[] | undefined>; body: Buffer; text: string };

/** One request to the server with the Host header set, as the proxy forwards it. */
export function send(port: number, host: string, path: string, options: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {}): Promise<HttpResult> {
    return new Promise((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port, path, method: options.method ?? "GET", headers: { host, ...options.headers }, agent: false }, (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => {
                const body = Buffer.concat(chunks);
                resolve({ status: res.statusCode!, headers: res.headers, body, text: body.toString("utf8") });
            });
        });
        req.on("error", reject);
        req.end(options.body);
    });
}

export type Frame = Record<string, unknown> & { op?: string; id?: unknown };

export type AppSocket = {
    frames: Frame[];
    /** Settles when the connection closes, from either side. */
    closed: Promise<void>;
    send(frame: unknown): void;
    take(match: (frame: Frame) => boolean, timeoutMs?: number): Promise<Frame>;
    close(): Promise<void>;
};

export const op = (name: string, id?: unknown) => (frame: Frame): boolean => frame.op === name && (id === undefined || frame.id === id);

/**
 * A browser on one app: it keeps the guest cookie the server sets, and sends the
 * headers a browser sends for a same-origin page, fetch or WebSocket.
 */
export class Browser {
    cookie = "";
    readonly origin: string;
    readonly host: string;
    readonly port: number;

    constructor(port: number, url: string) {
        this.port = port;
        this.origin = new URL(url).origin;
        this.host = new URL(url).host;
    }

    private keep(result: HttpResult): HttpResult {
        const setCookie = result.headers["set-cookie"];
        for (const line of Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : []) {
            const pair = line.split(";", 1)[0];
            if (/=$/.test(pair)) {
                this.cookie = "";
            }
            else {
                this.cookie = pair;
            }
        }
        return result;
    }

    private headers(extra: Record<string, string>): Record<string, string> {
        return { ...(this.cookie ? { cookie: this.cookie } : {}), ...extra };
    }

    async open(path = "/"): Promise<HttpResult> {
        return this.keep(await send(this.port, this.host, path, {
            headers: this.headers({ accept: "text/html", "sec-fetch-dest": "document", "sec-fetch-mode": "navigate", "sec-fetch-site": "none" })
        }));
    }

    async fetch(path: string, options: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {}): Promise<HttpResult> {
        return this.keep(await send(this.port, this.host, path, {
            method: options.method,
            body: options.body,
            headers: this.headers({ origin: this.origin, "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", ...options.headers })
        }));
    }

    socket(): Promise<AppSocket> {
        const ws = new WebSocket(`ws://127.0.0.1:${this.port}/__nook/ws`, { headers: this.headers({ host: this.host, origin: this.origin }) });
        const frames: Frame[] = [];
        const taken = new Set<Frame>();
        const waiters = new Set<() => void>();
        ws.on("message", (raw) => {
            frames.push(JSON.parse(String(raw)) as Frame);
            for (const wake of waiters) wake();
        });
        const socket: AppSocket = {
            frames,
            closed: new Promise((resolve) => ws.once("close", () => resolve())),
            send(frame) {
                ws.send(JSON.stringify(frame));
            },
            take(match, timeoutMs = 15_000) {
                return new Promise((resolve, reject) => {
                    const check = () => {
                        const frame = frames.find((candidate) => !taken.has(candidate) && match(candidate));
                        if (!frame) return false;
                        taken.add(frame);
                        waiters.delete(wake);
                        clearTimeout(timer);
                        resolve(frame);
                        return true;
                    };
                    const wake = () => { check(); };
                    const timer = setTimeout(() => {
                        waiters.delete(wake);
                        reject(new Error(`No matching frame within ${timeoutMs}ms. Received: ${JSON.stringify(frames)}`));
                    }, timeoutMs);
                    if (!check()) waiters.add(wake);
                });
            },
            close() {
                if (ws.readyState === WebSocket.CLOSED) return Promise.resolve();
                return new Promise((resolve) => {
                    ws.once("close", () => resolve());
                    ws.close();
                });
            }
        };
        return new Promise((resolve, reject) => {
            ws.once("open", () => resolve(socket));
            ws.once("unexpected-response", (_req, res) => reject(new Error(`WebSocket refused with ${res.statusCode}.`)));
            ws.once("error", reject);
        });
    }

    /** Opens the page, gets a guest session, and connects. */
    async connect(): Promise<AppSocket> {
        if (!this.cookie) {
            await this.open();
        }
        const socket = await this.socket();
        await socket.take(op("auth.result"));
        return socket;
    }
}

/** Runs a mutation and waits for its answer. */
export async function mutate(socket: AppSocket, id: number, name: string, ...args: unknown[]): Promise<Frame> {
    socket.send({ id, op: "mutation.run", name, args });
    return socket.take((frame) => frame.id === id && (frame.op === "mutation.result" || frame.op === "error"));
}

/** Subscribes to a query and returns its first value. */
export async function subscribe(socket: AppSocket, id: number, name: string, ...args: unknown[]): Promise<unknown> {
    socket.send({ id, op: "query.subscribe", name, args });
    const frame = await socket.take((candidate) => candidate.id === id && (candidate.op === "query.result" || candidate.op === "error" || candidate.op === "query.error"));
    if (frame.op !== "query.result") {
        throw new Error(`Query ${name} failed: ${JSON.stringify(frame)}`);
    }
    return frame.data;
}
