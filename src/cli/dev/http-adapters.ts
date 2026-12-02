const endpointBodyMaxBytes = 2 * 1024 * 1024;
import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import type { IncomingMessage } from "node:http";
export class RequestBodyTooLargeError extends Error {
    constructor(readonly maxBytes: number) {
        super(`Request body exceeds ${maxBytes} bytes.`);
        this.name = "RequestBodyTooLargeError";
    }
}
export async function readRequestBody(req: IncomingMessage, maxBytes: number = endpointBodyMaxBytes): Promise<Buffer> {
    // A declared length over the limit is refused before a byte is read.
    if (Number(req.headers?.["content-length"] ?? 0) > maxBytes) {
        throw new RequestBodyTooLargeError(maxBytes);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
        total += chunk.byteLength;
        if (total > maxBytes) {
            throw new RequestBodyTooLargeError(maxBytes);
        }
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}
export function headersFromNodeRequest(headers: IncomingHttpHeaders): Record<string, string> {
    const clean: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers ?? {})) {
        if (Array.isArray(value)) {
            clean[name.toLowerCase()] = value.join(", ");
        }
        else if (value !== undefined) {
            clean[name.toLowerCase()] = String(value);
        }
    }
    return clean;
}
export function createEndpointRequest({ body, headers, method, url }: {
    body: Buffer | Uint8Array;
    headers: IncomingHttpHeaders;
    method?: string;
    url: URL;
}): {
    headers: {
        entries(): MapIterator<[string, string]>;
        get(name: string): string | null;
        has(name: string): boolean;
    };
    method: string;
    path: string;
    query: URLSearchParams;
    url: string;
    bytes(): Promise<Uint8Array<ArrayBuffer>>;
    json(): Promise<unknown>;
    text(): Promise<string>;
} {
    const requestUrl = new URL(url.href);
    const headerMap = new Map(Object.entries(headersFromNodeRequest(headers)));
    const requestBody = Buffer.from(body);
    return {
        headers: {
            entries() {
                return headerMap.entries();
            },
            get(name) {
                return headerMap.get(String(name).toLowerCase()) ?? null;
            },
            has(name) {
                return headerMap.has(String(name).toLowerCase());
            }
        },
        method: String(method ?? "GET").toUpperCase(),
        path: requestUrl.pathname,
        query: new URLSearchParams(requestUrl.searchParams),
        url: requestUrl.href,
        async bytes() {
            return new Uint8Array(requestBody);
        },
        async json() {
            return JSON.parse(requestBody.toString("utf8"));
        },
        async text() {
            return requestBody.toString("utf8");
        }
    };
}
function endpointBodyToBuffer(body: unknown): Buffer {
    if (body === undefined || body === null) {
        return Buffer.alloc(0);
    }
    if (Buffer.isBuffer(body)) {
        return body;
    }
    if (typeof body === "string") {
        return Buffer.from(body, "utf8");
    }
    if (body instanceof ArrayBuffer) {
        return Buffer.from(body);
    }
    if (ArrayBuffer.isView(body)) {
        return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    }
    return Buffer.from(JSON.stringify(body ?? null), "utf8");
}
export function endpointStatus(status: unknown, fallback: number = 200): number {
    const parsed = Number(status);
    return Number.isInteger(parsed) && parsed >= 100 && parsed <= 599 ? parsed : fallback;
}
export function headersToObject(headers: unknown = {}): Record<string, string> {
    if (!headers) {
        return {};
    }
    if (typeof (headers as { entries?: unknown }).entries === "function") {
        return Object.fromEntries(Array.from((headers as { entries(): Iterable<[unknown, unknown]> }).entries()).map(([key, value]) => [
            String(key),
            String(value)
        ]));
    }
    if (Array.isArray(headers)) {
        return Object.fromEntries((headers as [unknown, unknown][]).map(([key, value]) => [String(key), String(value)]));
    }
    if (typeof headers === "object") {
        return Object.fromEntries(Object.entries(headers as Record<string, unknown>).map(([key, value]) => [String(key), String(value)]));
    }
    return {};
}
export async function normalizeEndpointResponse(result: unknown): Promise<{
    body: Buffer<ArrayBufferLike>;
    headers: Record<string, string>;
    status: number;
}> {
    if (result === undefined || result === null) {
        return { body: Buffer.alloc(0), headers: {}, status: 204 };
    }
    if (typeof Response !== "undefined" && result instanceof Response) {
        return {
            body: Buffer.from(await result.arrayBuffer()),
            headers: headersToObject(result.headers),
            status: endpointStatus(result.status)
        };
    }
    if (typeof result === "object" && (result as { kind?: unknown }).kind === "response") {
        const response = result as { body?: unknown; headers?: unknown; status?: unknown };
        return {
            body: endpointBodyToBuffer(response.body),
            headers: headersToObject(response.headers),
            status: endpointStatus(response.status)
        };
    }
    if (typeof result === "string") {
        return {
            body: endpointBodyToBuffer(result),
            headers: { "Content-Type": "text/plain; charset=utf-8" },
            status: 200
        };
    }
    return {
        body: endpointBodyToBuffer(result),
        headers: { "Content-Type": "application/json; charset=utf-8" },
        status: 200
    };
}
export function sanitizeEndpointResponseHeaders(headers: Record<string, unknown> = {}): Record<string, string> {
    const blocked = new Set(["clear-site-data", "connection", "content-length", "date", "keep-alive", "transfer-encoding", "upgrade"]);
    const clean: Record<string, string> = {};
    for (const [rawName, rawValue] of Object.entries(headers)) {
        const name = String(rawName);
        const lower = name.toLowerCase();
        if (!/^[a-z0-9!#$%&'*+.^_`|~-]+$/i.test(name) || blocked.has(lower)) {
            continue;
        }
        const value = String(rawValue);
        if (lower === "set-cookie" && /(?:^|,)\s*(?:__(?:Host|Secure)-)?nook_guest_[a-f0-9]+\s*=/i.test(value)) {
            continue;
        }
        clean[lower] = value;
    }
    return clean;
}
export function sendEndpointResponse(res: ServerResponse, response: {
    body?: Buffer;
    headers: Record<string, unknown>;
    status: number;
}): void {
    const body = response.body ?? Buffer.alloc(0);
    res.writeHead(response.status, {
        ...sanitizeEndpointResponseHeaders(response.headers),
        "Content-Length": String(body.byteLength)
    });
    res.end(body);
}
export function endpointDefinitions(app: {
    endpoints?: Record<string, unknown>;
}): {
    handler: unknown;
    method: string;
    name: string;
    path: string;
    readOnly: boolean;
}[] {
    return Object.entries(app.endpoints ?? {}).map(([name, endpoint]) => {
        const value = endpoint as {
            handler?: unknown;
            method?: unknown;
            path?: unknown;
            readOnly?: unknown;
        } | null | undefined;
        return {
            handler: value?.handler ?? endpoint,
            method: String(value?.method ?? "").toUpperCase(),
            name,
            path: String(value?.path ?? ""),
            readOnly: value?.readOnly === true
        };
    });
}
export function findEndpoint(app: {
    endpoints?: Record<string, unknown>;
}, method: string | undefined, path: string): {
    handler: unknown;
    method: string;
    name: string;
    path: string;
    readOnly: boolean;
} | null {
    const requestMethod = String(method ?? "GET").toUpperCase();
    return endpointDefinitions(app).find((endpoint) => endpoint.method === requestMethod && endpoint.path === path) ?? null;
}
