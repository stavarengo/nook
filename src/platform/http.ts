import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import type { OriginName } from "./config.js";
import type { AppHost, AppTarget, PlatformServices, Route, RouteContext } from "./module.js";
import { storedFileHeaders } from "../storage.js";

/** A client error a handler throws; the front answers `{ error: message, ...extra }` with `status`. */
export class HttpError extends Error {
    constructor(readonly status: number, message: string, readonly extra: Record<string, unknown> = {}) {
        super(message);
        this.name = "HttpError";
    }
}

export function json(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
    return new Response(JSON.stringify(body), { status: init.status ?? 200, headers: { "content-type": "application/json", ...init.headers } });
}

/** The request body as JSON, or a 400 HttpError. */
export async function readJson(request: Request, { uniqueFlatFields = false } = {}): Promise<unknown> {
    let text: string;
    let value: unknown;
    try {
        text = await request.text();
        value = JSON.parse(text);
    }
    catch {
        throw new HttpError(400, "The request body is not valid JSON.");
    }
    if (uniqueFlatFields) {
        const fields = value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
        const flat = fields !== null && Object.values(fields).every((field) => field === null || typeof field !== "object");
        // JSON.parse keeps only the last value of a repeated field. In a flat object each colon outside a string introduces one field.
        if (!flat || text.replace(/"(?:[^"\\]|\\.)*"/g, "").split(":").length - 1 !== Object.keys(fields).length) {
            throw new HttpError(400, "Send each field once in a flat JSON object.");
        }
    }
    return value;
}

const PLATFORM_HEADERS: Record<string, string> = {
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    "referrer-policy": "no-referrer",
    "strict-transport-security": "max-age=31536000",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY"
};

// Apps choose their own framing, caching and content policy; these hold for any of them.
const APP_HEADERS: Record<string, string> = {
    "referrer-policy": "strict-origin-when-cross-origin",
    "strict-transport-security": "max-age=31536000",
    "x-content-type-options": "nosniff"
};

/** Where `nook check-proxy` reads what the server sends, on a platform host and on any app host. */
export const PROXY_CHECK_PATH = "/__nook/proxy-check";
const PROXY_CHECK_SLUG = "proxy-check";

// The headers whose loss or rewrite on the way to the browser removes a protection: the platform pages' framing,
// content and referrer policies, and on app hosts those of a stored SVG, the file type that most needs them.
function proxyCheckHeaders(platform: boolean): Record<string, string> {
    if (platform) {
        const { "cache-control": _cache, "strict-transport-security": _sts, ...checked } = PLATFORM_HEADERS;
        return checked;
    }
    const file = Object.fromEntries(Object.entries(storedFileHeaders("image/svg+xml")).map(([name, value]) => [name.toLowerCase(), value]));
    const { "content-type": _type, ...checked } = file;
    return { ...checked, "referrer-policy": APP_HEADERS["referrer-policy"] };
}

const METHODS = new Set<string>(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const SKIPPED_REQUEST_HEADERS = new Set(["host", "connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer", "content-length"]);

type Segment = { kind: "static"; value: string } | { kind: "param"; name: string } | { kind: "rest" };
type CompiledRoute = { route: Route; origin: OriginName; module: string; segments: Segment[] };
export type RouteTable = { module: string; origin: OriginName; routes: Route[]; notFound?: () => Response };

function compile(path: string): Segment[] {
    if (!path.startsWith("/")) {
        throw new Error(`Route path ${JSON.stringify(path)} must start with /.`);
    }
    const parts = path.slice(1).split("/");
    return parts.map((part, index): Segment => {
        if (part === "*") {
            if (index !== parts.length - 1) {
                throw new Error(`Route path ${JSON.stringify(path)} may use * only as its last segment.`);
            }
            return { kind: "rest" };
        }
        const param = /^\{([A-Za-z][A-Za-z0-9_]*)\}$/.exec(part);
        return param ? { kind: "param", name: param[1] } : { kind: "static", value: part };
    });
}

function shape(segments: Segment[]): string {
    return segments.map((segment) => segment.kind === "static" ? segment.value : segment.kind === "param" ? "{}" : "*").join("/");
}

const RANK = { static: 0, param: 1, rest: 2 };

function match(segments: Segment[], parts: string[]): Record<string, string> | null {
    const params: Record<string, string> = {};
    for (let index = 0; index < segments.length; index += 1) {
        const segment = segments[index];
        if (segment.kind === "rest") {
            params["*"] = parts.slice(index).join("/");
            return params;
        }
        if (index >= parts.length) {
            return null;
        }
        if (segment.kind === "static" ? segment.value !== parts[index] : parts[index] === "") {
            return null;
        }
        if (segment.kind === "param") {
            params[segment.name] = parts[index];
        }
    }
    return segments.length === parts.length ? params : null;
}

function moreSpecific(left: Segment[], right: Segment[]): boolean {
    for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
        if (RANK[left[index].kind] !== RANK[right[index].kind]) {
            return RANK[left[index].kind] < RANK[right[index].kind];
        }
    }
    return left.length > right.length;
}

/** The decoded segments of a request path, or null when one does not decode. */
function pathParts(path: string): string[] | null {
    try {
        return path.slice(1).split("/").map(decodeURIComponent);
    }
    catch {
        return null;
    }
}

function hostOf(origin: string): string {
    return new URL(origin).host;
}

/** The front's routing table: routes by host, refusing two routes with the same method and path on one host. */
function buildHosts(services: PlatformServices, tables: RouteTable[]): { hosts: Map<string, CompiledRoute[]>; notFoundPages: Map<string, () => Response> } {
    const hosts = new Map<string, CompiledRoute[]>();
    const notFoundPages = new Map<string, () => Response>();
    for (const origin of Object.values(services.config.origins)) {
        hosts.set(hostOf(origin), []);
    }
    const seen = new Map<string, string>();
    for (const table of tables) {
        const host = hostOf(services.config.origins[table.origin]);
        if (table.notFound) {
            if (notFoundPages.has(host)) {
                throw new Error(`Module ${table.module} gives ${host} a not-found page, but another module already does.`);
            }
            notFoundPages.set(host, table.notFound);
        }
        for (const route of table.routes) {
            if (!METHODS.has(route.method)) {
                throw new Error(`Module ${table.module} registers ${route.method} ${route.path}, which is not a supported method.`);
            }
            const segments = compile(route.path);
            const key = `${host} ${route.method} ${shape(segments)}`;
            const previous = seen.get(key);
            if (previous) {
                throw new Error(`Modules ${previous} and ${table.module} both register ${route.method} ${route.path} on ${host}.`);
            }
            if (shape(segments) === "healthz") {
                throw new Error(`Module ${table.module} registers /healthz, which the front answers itself.`);
            }
            if ((route.maxBodyBytes ?? 0) > services.config.limits.requestBodyBytes && !route.admit) {
                throw new Error(`Module ${table.module} lets ${route.method} ${route.path} take a body above the request limit, so it must check who may send one in admit before the body is read.`);
            }
            seen.set(key, table.module);
            hosts.get(host)!.push({ route, origin: table.origin, module: table.module, segments });
        }
    }
    return { hosts, notFoundPages };
}

function normalizeHost(value: string | undefined): string {
    return (value ?? "").trim().toLowerCase().replace(/\.(?=:\d+$|$)/, "");
}

class BodyTooLarge extends Error {}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
    if (Number(req.headers["content-length"] ?? 0) > limit) {
        throw new BodyTooLarge();
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > limit) {
            throw new BodyTooLarge();
        }
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

function toRequest(req: IncomingMessage, url: URL, body: Buffer | null): Request {
    const headers = new Headers();
    for (let index = 0; index < req.rawHeaders.length; index += 2) {
        const name = req.rawHeaders[index].toLowerCase();
        if (!SKIPPED_REQUEST_HEADERS.has(name)) {
            headers.append(name, req.rawHeaders[index + 1]);
        }
    }
    return new Request(url, { method: req.method, headers, body: body && body.length > 0 ? new Uint8Array(body) : null });
}

async function writeResponse(res: ServerResponse, response: Response, method: string): Promise<void> {
    const headers: Record<string, string | string[]> = {};
    response.headers.forEach((value, name) => {
        if (name !== "set-cookie") headers[name] = value;
    });
    const cookies = response.headers.getSetCookie();
    if (cookies.length > 0) {
        headers["set-cookie"] = cookies;
    }
    res.writeHead(response.status, headers);
    if (method === "HEAD" || !response.body) {
        res.end();
        await response.body?.cancel();
        return;
    }
    await pipeline(Readable.fromWeb(response.body as ReadableStream<Uint8Array>), res);
}

/** Where a request comes from, for rate limits and logs and nothing else: the peer address, or, with `trustedProxy` (exactly one trusted proxy in front), the last X-Forwarded-For entry, which that proxy added. The client writes every entry before it. */
export function clientAddress(req: IncomingMessage, trustedProxy: boolean): string {
    const forwarded = trustedProxy ? String(req.headers["x-forwarded-for"] ?? "").split(",").at(-1)?.trim() ?? "" : "";
    const address = isIP(forwarded) ? forwarded : req.socket.remoteAddress ?? "";
    return address.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, "");
}

function errorBody(status: number, message: string, extra: Record<string, unknown> = {}): Response {
    return json({ error: message, ...extra }, { status });
}

export type Front = {
    server: Server;
    /** Requests started and not yet answered. */
    inFlight(): number;
    /** From now on, answer 503 and close connections; wait until no request is in flight or `graceMs` passes. */
    drain(graceMs: number): Promise<void>;
};

/** The single HTTP listener: dispatches by Host to platform routes, to the app host, or to 404. */
export function createFront(services: PlatformServices, tables: RouteTable[], appHost: AppHost | null): Front {
    const { config, log } = services;
    const { hosts, notFoundPages } = buildHosts(services, tables);
    let inFlight = 0;
    let draining = false;
    let idle: (() => void) | null = null;

    const resolveApp = (host: string, req: IncomingMessage): AppTarget | null => {
        const slug = config.appUrlTemplate.slugFromHost(host);
        const app = slug === null ? null : services.platform.getAppBySlug(slug);
        return app && slug !== null ? { app, origin: config.appUrlTemplate.originFor(slug), clientAddress: clientAddress(req, config.trustedProxy) } : null;
    };

    const health = (): Response => {
        if (draining) {
            return errorBody(503, "Stopping.");
        }
        services.platform.ping();
        return json({ status: "ok" });
    };

    /** The probe answers with the headers it lists in its body, so a client can tell what a proxy on the way changed. */
    const proxyCheck = (platform: boolean): Response => {
        const headers = proxyCheckHeaders(platform);
        const appCheck = platform ? { appCheck: `${config.appUrlTemplate.originFor(PROXY_CHECK_SLUG)}${PROXY_CHECK_PATH}` } : {};
        return json({ headers, ...appCheck }, { headers: { ...(platform ? PLATFORM_HEADERS : APP_HEADERS), ...headers, "cache-control": "no-store" } });
    };

    /** A page for a browser that asked for one, so a mistyped address is not answered with JSON. API clients keep the JSON 404. */
    const notFound = (req: IncomingMessage, host: string): Response => {
        const page = notFoundPages.get(host);
        const wantsPage = (req.method === "GET" || req.method === "HEAD") && /\btext\/html\b/.test(String(req.headers.accept ?? ""));
        if (page && wantsPage) {
            return page();
        }
        return errorBody(404, "Not found.");
    };

    async function dispatchPlatform(req: IncomingMessage, host: string, routes: CompiledRoute[], path: string, search: string, requestId: string, client: string): Promise<Response> {
        if (path === "/healthz" && (req.method === "GET" || req.method === "HEAD")) {
            return health();
        }
        const parts = pathParts(path);
        if (!parts) {
            return errorBody(400, "The request path is not valid.");
        }
        const matching = routes.flatMap((compiled) => {
            const params = match(compiled.segments, parts);
            return params ? [{ compiled, params }] : [];
        });
        const forMethod = (method: string) => matching
            .filter(({ compiled }) => compiled.route.method === method)
            .reduce<(typeof matching)[number] | null>((best, candidate) => !best || moreSpecific(candidate.compiled.segments, best.compiled.segments) ? candidate : best, null);
        const best = forMethod(req.method!) ?? (req.method === "HEAD" ? forMethod("GET") : null);
        if (!best) {
            if (matching.length > 0) {
                const allow = [...new Set(matching.map(({ compiled }) => compiled.route.method))].sort().join(", ");
                return json({ error: "Method not allowed." }, { status: 405, headers: { allow } });
            }
            return notFound(req, host);
        }
        const { compiled, params } = best;
        const origin = config.origins[compiled.origin];
        const url = new URL(`${path}${search}`, origin);
        const hasBody = req.method !== "GET" && req.method !== "HEAD";
        const bare: RouteContext = { request: toRequest(req, url, null), url, params, origin, clientAddress: client, requestId };
        await compiled.route.admit?.(bare);
        const body = hasBody ? await readBody(req, compiled.route.maxBodyBytes ?? config.limits.requestBodyBytes) : null;
        const response = await compiled.route.handler({ ...bare, request: toRequest(req, url, body) });
        if (!(response instanceof Response)) {
            throw new Error(`Route ${compiled.route.method} ${compiled.route.path} of module ${compiled.module} returned something other than a Response.`);
        }
        return response;
    }

    async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
        const requestId = randomUUID();
        const started = performance.now();
        const host = normalizeHost(req.headers.host);
        const rawUrl = req.url ?? "";
        // Only origin-form targets; prefixing keeps "//x" a path instead of a host. A path that still starts with "//" after parsing,
        // as "/\x" does, would name a host once resolved against an origin, so it is refused like a target that does not parse.
        const requestUrl = rawUrl.startsWith("/") ? URL.parse(`http://request.invalid${rawUrl}`) : null;
        const path = requestUrl && !requestUrl.pathname.startsWith("//") ? requestUrl.pathname : "";
        const client = clientAddress(req, config.trustedProxy);
        inFlight += 1;
        res.setHeader("x-request-id", requestId);
        res.on("close", () => {
            inFlight -= 1;
            log.info("request", { requestId, method: req.method, host, path, client, status: res.statusCode, ms: Math.round(performance.now() - started) });
            if (inFlight === 0) idle?.();
        });
        const platformRoutes = hosts.get(host);
        const applyHeaders = (headers: Record<string, string>) => {
            for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
        };
        try {
            if (path === PROXY_CHECK_PATH && (req.method === "GET" || req.method === "HEAD") && !draining && (platformRoutes || config.appUrlTemplate.slugFromHost(host) !== null)) {
                await writeResponse(res, proxyCheck(Boolean(platformRoutes)), req.method);
                return;
            }
            const target = platformRoutes ? null : resolveApp(host, req);
            applyHeaders(target ? APP_HEADERS : PLATFORM_HEADERS);
            const parts = platformRoutes && path ? pathParts(path) : null;
            const cors = parts ? platformRoutes?.find((compiled) => compiled.route.cors && match(compiled.segments, parts))?.route.cors : undefined;
            if (cors) {
                applyHeaders(cors(req.headers.origin ?? null));
            }
            if (draining) {
                res.setHeader("connection", "close");
                await writeResponse(res, errorBody(503, "Stopping."), req.method ?? "GET");
                return;
            }
            if (!path || !METHODS.has(req.method ?? "")) {
                await writeResponse(res, errorBody(400, "Bad request."), req.method ?? "GET");
                return;
            }
            if (target && appHost) {
                await appHost.request(req, res, target);
                return;
            }
            const response = platformRoutes
                ? await dispatchPlatform(req, host, platformRoutes, path, requestUrl!.search, requestId, client)
                : !target && path === "/healthz" && (req.method === "GET" || req.method === "HEAD") ? health() : errorBody(404, "Not found.");
            await writeResponse(res, response, req.method ?? "GET");
        }
        catch (error) {
            if (!res.headersSent && !res.hasHeader("x-content-type-options")) {
                applyHeaders(PLATFORM_HEADERS);
            }
            // A refusal sent before the body was read closes the connection, so the client cannot go on sending it.
            if (!req.complete && !res.headersSent) {
                res.setHeader("connection", "close");
            }
            if (error instanceof BodyTooLarge) {
                await writeResponse(res, errorBody(413, "The request body is too large."), "POST").catch(() => res.destroy());
                return;
            }
            if (error instanceof HttpError) {
                await writeResponse(res, errorBody(error.status, error.message, error.extra), req.method ?? "GET").catch(() => res.destroy());
                return;
            }
            log.error("request failed", { requestId, method: req.method, host, path, error });
            if (res.headersSent) {
                res.destroy();
                return;
            }
            await writeResponse(res, errorBody(500, "Internal server error.", { requestId }), req.method ?? "GET").catch(() => res.destroy());
        }
    }

    const server = createServer({ requestTimeout: 300_000, headersTimeout: 100_000, keepAliveTimeout: 95_000 }, (req, res) => {
        void handle(req, res);
    });
    server.on("upgrade", (req: IncomingMessage, socket, head: Buffer) => {
        const host = normalizeHost(req.headers.host);
        try {
            const target = hosts.has(host) || draining ? null : resolveApp(host, req);
            if (target && appHost) {
                appHost.upgrade(req, socket, head, target);
                return;
            }
            socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        }
        catch (error) {
            log.error("upgrade failed", { host, error });
            socket.destroy();
        }
    });

    return {
        server,
        inFlight: () => inFlight,
        drain(graceMs) {
            draining = true;
            server.closeIdleConnections();
            if (inFlight === 0) {
                return Promise.resolve();
            }
            return new Promise((resolve) => {
                const timer = setTimeout(done, graceMs);
                function done() {
                    clearTimeout(timer);
                    idle = null;
                    resolve();
                }
                idle = done;
            });
        }
    };
}
