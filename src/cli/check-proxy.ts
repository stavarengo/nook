// `nook check-proxy`: reads the server's header probe through the proxy, on the platform address and on an app
// address, over HTTP/2 and HTTP/1.1, and fails when a header did not arrive exactly as the server sent it.
import { connect as connectHttp2, type IncomingHttpHeaders } from "node:http2";
import { request as httpsRequest } from "node:https";
import { connect as connectTls, type TLSSocket } from "node:tls";
import { cliCommand } from "../command.js";
import { PROXY_CHECK_PATH } from "../platform/http.js";
import { hasFlag, positionals, usageError } from "./args.js";
import { controlApiUrl } from "./control-api.js";

const TIMEOUT_MS = 10_000;
type Arrived = { status: number; headers: Record<string, string>; body: string };
type Difference = { name: string; sent: string; received: string | null };
type Check = { url: string; protocol: "HTTP/2" | "HTTP/1.1"; checked: number; differences: Difference[]; error?: string };

function joined(value: string | string[] | number | undefined): string | undefined {
    return value === undefined ? undefined : Array.isArray(value) ? value.join(", ") : String(value);
}

function withTimeout<T>(what: string, run: (fail: (error: Error) => void) => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${what} did not answer within ${TIMEOUT_MS / 1000} s.`)), TIMEOUT_MS);
        run(reject).then(resolve, reject).finally(() => clearTimeout(timer));
    });
}

/** A TLS connection that offers HTTP/2 first, as a browser does, and the protocol the server chose. */
function negotiate(url: URL): Promise<TLSSocket> {
    return new Promise((resolve, reject) => {
        const socket = connectTls({ host: url.hostname, port: Number(url.port || 443), servername: url.hostname, ALPNProtocols: ["h2", "http/1.1"] });
        socket.once("secureConnect", () => resolve(socket));
        socket.once("error", reject);
    });
}

function getHttp2(url: URL, socket: TLSSocket): Promise<Arrived> {
    return withTimeout(`${url.origin} over HTTP/2`, (fail) => new Promise((resolve) => {
        const session = connectHttp2(url.origin, { createConnection: () => socket });
        session.on("error", fail);
        // Without it Node sends the default port in :authority, which no browser does.
        const stream = session.request({ ":path": url.pathname, ":authority": url.host });
        stream.on("error", fail);
        let arrived: IncomingHttpHeaders = {};
        let body = "";
        stream.on("response", (headers) => { arrived = headers; });
        stream.setEncoding("utf8").on("data", (chunk: string) => { body += chunk; });
        stream.on("end", () => {
            session.close();
            const headers: Record<string, string> = {};
            for (const [name, value] of Object.entries(arrived)) {
                const text = joined(value);
                if (!name.startsWith(":") && text !== undefined) headers[name] = text;
            }
            resolve({ status: Number(arrived[":status"]), headers, body });
        });
    }));
}

function getHttp1(url: URL): Promise<Arrived> {
    return withTimeout(`${url.origin} over HTTP/1.1`, (fail) => new Promise((resolve) => {
        const req = httpsRequest(url, { agent: false }, (res) => {
            let body = "";
            res.setEncoding("utf8").on("data", (chunk: string) => { body += chunk; });
            res.on("end", () => {
                // The raw list keeps every copy of a header that a proxy added a second time.
                const headers: Record<string, string> = {};
                for (let index = 0; index < res.rawHeaders.length; index += 2) {
                    const name = res.rawHeaders[index].toLowerCase();
                    const value = res.rawHeaders[index + 1];
                    headers[name] = name in headers ? `${headers[name]}, ${value}` : value;
                }
                resolve({ status: res.statusCode ?? 0, headers, body });
            });
        });
        req.on("error", fail);
        req.end();
    }));
}

/** What the probe said it sent, from the body that came with the headers. */
function sentHeaders(url: URL, arrived: Arrived): { headers: Record<string, string>; appCheck?: string } {
    let parsed: unknown = null;
    try {
        parsed = JSON.parse(arrived.body);
    }
    catch {
        // Handled below with the status.
    }
    const probe = parsed as { headers?: Record<string, string>; appCheck?: string } | null;
    if (arrived.status !== 200 || !arrived.headers["x-request-id"] || !probe?.headers) {
        throw new Error(`${url.href} answered HTTP ${arrived.status} without the probe's answer, so the request did not reach a Nook server that has the check. Make sure the address is your Nook server and the server runs this version.`);
    }
    return { headers: probe.headers, appCheck: probe.appCheck };
}

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** Both protocols the server offers at `url`; HTTP/2 only when it negotiates it, since browsers use it whenever it does. */
async function checkAddress(url: URL): Promise<{ checks: Check[]; appCheck?: string }> {
    let appCheck: string | undefined;
    const attempt = async (protocol: Check["protocol"], get: () => Promise<Arrived>): Promise<Check> => {
        try {
            const arrived = await get();
            const sent = sentHeaders(url, arrived);
            appCheck ??= sent.appCheck;
            const differences = Object.entries(sent.headers)
                .map(([name, value]) => ({ name, sent: value, received: arrived.headers[name] ?? null }))
                .filter((entry) => entry.received !== entry.sent);
            return { url: url.origin, protocol, checked: Object.keys(sent.headers).length, differences };
        }
        catch (error) {
            return { url: url.origin, protocol, checked: 0, differences: [], error: message(error) };
        }
    };
    const checks: Check[] = [];
    const socket = await negotiate(url).catch((error: unknown) => {
        checks.push({ url: url.origin, protocol: "HTTP/1.1", checked: 0, differences: [], error: `Could not open a TLS connection to ${url.host}: ${message(error)}` });
        return null;
    });
    if (!socket) {
        return { checks };
    }
    if (socket.alpnProtocol === "h2") {
        checks.push(await attempt("HTTP/2", () => getHttp2(url, socket)));
    }
    else {
        socket.destroy();
    }
    checks.push(await attempt("HTTP/1.1", () => getHttp1(url)));
    return { checks, appCheck };
}

function describe(check: Check): string[] {
    if (check.error) {
        return [`FAIL  ${check.url} over ${check.protocol}`, `        ${check.error}`];
    }
    if (check.differences.length === 0) {
        return [`ok    ${check.url} over ${check.protocol}: ${check.checked} headers as sent`];
    }
    return [
        `FAIL  ${check.url} over ${check.protocol}`,
        ...check.differences.map((difference) => difference.received === null
            ? `        ${difference.name}: missing. Nook sent ${JSON.stringify(difference.sent)}`
            : `        ${difference.name}: arrived as ${JSON.stringify(difference.received)}. Nook sent ${JSON.stringify(difference.sent)}`)
    ];
}

/** `nook check-proxy [--api <url>] [--json]`. Sends no credential. */
export async function checkProxyCommand(args: string[]): Promise<void> {
    const extra = positionals(args);
    if (extra.length > 0) {
        usageError(`${cliCommand} check-proxy takes no arguments, got ${extra.join(" ")}.`);
    }
    const platform = new URL(PROXY_CHECK_PATH, controlApiUrl(args));
    const first = await checkAddress(platform);
    const checks = [...first.checks];
    if (first.appCheck) {
        checks.push(...(await checkAddress(new URL(first.appCheck))).checks);
    }
    const failed = checks.filter((check) => check.error || check.differences.length > 0);
    process.exitCode = failed.length > 0 ? 1 : 0;
    if (hasFlag(args, "--json")) {
        console.log(JSON.stringify({ ok: failed.length === 0, checks }, null, 2));
        return;
    }
    for (const check of checks) {
        for (const line of describe(check)) console.log(line);
    }
    console.log(failed.length === 0
        ? "Every header arrived as Nook sent it."
        : `${failed.length} of ${checks.length} checks failed. Your proxy must pass these headers through unchanged; ${cliCommand} docs self-hosting says why.`);
}
