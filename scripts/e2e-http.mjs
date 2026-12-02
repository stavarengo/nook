import https from "node:https";
import tls from "node:tls";
import { WebSocket } from "ws";

/**
 * HTTPS and WebSocket client that connects to a local proxy address while sending
 * the target hostname for SNI and Host, verifying the TLS certificate strictly
 * against the supplied CA certificate.
 */
export function createProxyClient({ bindAddr, httpsPort, caPem }) {
    function connectTls(hostname) {
        return tls.connect({
            host: bindAddr,
            port: httpsPort,
            servername: hostname,
            ca: [caPem],
            rejectUnauthorized: true
        });
    }

    function request(urlString, { method = "GET", headers = {}, body = null, timeoutMs = 15_000 } = {}) {
        const target = new URL(urlString);
        if (target.protocol !== "https:") {
            throw new Error(`Expected an https:// URL, got ${urlString}`);
        }
        const payload = body === null || body === undefined
            ? null
            : Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
        const requestHeaders = {
            Host: target.host,
            ...headers
        };
        if (payload !== null && !Object.keys(requestHeaders).some((key) => key.toLowerCase() === "content-length")) {
            requestHeaders["Content-Length"] = String(payload.byteLength);
        }
        return new Promise((resolve, reject) => {
            const req = https.request({
                method,
                path: `${target.pathname}${target.search}`,
                headers: requestHeaders,
                createConnection: () => connectTls(target.hostname),
                timeout: timeoutMs
            }, (res) => {
                const chunks = [];
                res.on("data", (chunk) => chunks.push(chunk));
                res.on("end", () => {
                    const bytes = Buffer.concat(chunks);
                    const text = bytes.toString("utf8");
                    const setCookies = Array.isArray(res.headers["set-cookie"])
                        ? res.headers["set-cookie"]
                        : res.headers["set-cookie"] ? [res.headers["set-cookie"]] : [];
                    resolve({
                        status: res.statusCode ?? 0,
                        headers: res.headers,
                        setCookies,
                        bytes,
                        text,
                        json() {
                            return JSON.parse(text);
                        }
                    });
                });
                res.on("error", reject);
            });
            req.on("timeout", () => {
                req.destroy(new Error(`HTTPS request timed out after ${timeoutMs}ms: ${method} ${urlString}`));
            });
            req.on("error", reject);
            if (payload !== null) {
                req.write(payload);
            }
            req.end();
        });
    }

    function openWebSocket(urlString, { protocols, headers = {}, timeoutMs = 15_000 } = {}) {
        const target = new URL(urlString);
        if (target.protocol !== "wss:") {
            throw new Error(`Expected a wss:// URL, got ${urlString}`);
        }
        const agent = new https.Agent({ keepAlive: false });
        agent.createConnection = () => connectTls(target.hostname);
        const ws = new WebSocket(urlString, protocols, {
            agent,
            headers: {
                Host: target.host,
                ...headers
            },
            handshakeTimeout: timeoutMs
        });
        const queue = [];
        const waiters = [];
        let closed = false;
        let closeError = null;

        ws.on("message", (raw) => {
            const parsed = JSON.parse(String(raw));
            const next = waiters.shift();
            if (next) {
                next.resolve(parsed);
            }
            else {
                queue.push(parsed);
            }
        });
        ws.on("error", (error) => {
            closeError ??= error;
            while (waiters.length > 0) {
                waiters.shift().reject(error);
            }
        });
        ws.on("close", (code, reason) => {
            closed = true;
            const err = closeError ?? new Error(`WebSocket closed (code ${code}${reason?.length ? `: ${reason}` : ""})`);
            while (waiters.length > 0) {
                waiters.shift().reject(err);
            }
        });

        const opened = new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                ws.terminate();
                reject(new Error(`WebSocket open timed out after ${timeoutMs}ms: ${urlString}`));
            }, timeoutMs);
            ws.once("open", () => {
                clearTimeout(timer);
                resolve();
            });
            ws.once("error", (error) => {
                clearTimeout(timer);
                reject(error);
            });
            ws.once("unexpected-response", (_req, res) => {
                clearTimeout(timer);
                ws.terminate();
                reject(new Error(`WebSocket upgrade rejected with HTTP ${res.statusCode}`));
            });
        });

        function nextMessage(waitMs = timeoutMs) {
            if (queue.length > 0) {
                return Promise.resolve(queue.shift());
            }
            if (closed) {
                return Promise.reject(closeError ?? new Error("WebSocket already closed"));
            }
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    const index = waiters.indexOf(entry);
                    if (index !== -1) {
                        waiters.splice(index, 1);
                    }
                    reject(new Error(`Timed out waiting for WebSocket message after ${waitMs}ms`));
                }, waitMs);
                const entry = {
                    resolve(value) {
                        clearTimeout(timer);
                        resolve(value);
                    },
                    reject(error) {
                        clearTimeout(timer);
                        reject(error);
                    }
                };
                waiters.push(entry);
            });
        }

        async function waitFor(predicate, label, waitMs = timeoutMs) {
            const deadline = Date.now() + waitMs;
            while (true) {
                const remaining = deadline - Date.now();
                if (remaining <= 0) {
                    throw new Error(`Timed out waiting for ${label}`);
                }
                const message = await nextMessage(remaining);
                if (predicate(message)) {
                    return message;
                }
            }
        }

        function send(message) {
            ws.send(JSON.stringify(message));
        }

        function close() {
            return new Promise((resolve) => {
                if (ws.readyState === WebSocket.CLOSED) {
                    resolve();
                    return;
                }
                ws.once("close", () => resolve());
                ws.close();
                setTimeout(() => {
                    ws.terminate();
                    resolve();
                }, 1000).unref();
            });
        }

        return opened.then(() => ({ ws, send, nextMessage, waitFor, close }));
    }

    return { request, openWebSocket };
}

export class CookieJar {
    #hosts = new Map();

    storeFrom(urlString, setCookies) {
        const host = new URL(urlString).host.toLowerCase();
        let jar = this.#hosts.get(host);
        if (!jar) {
            jar = new Map();
            this.#hosts.set(host, jar);
        }
        for (const raw of setCookies ?? []) {
            const [pair, ...attrs] = raw.split(";");
            const eq = pair.indexOf("=");
            if (eq === -1) {
                continue;
            }
            const name = pair.slice(0, eq).trim();
            const value = pair.slice(eq + 1).trim();
            const maxAge = attrs
                .map((attr) => attr.trim())
                .find((attr) => /^max-age=/i.test(attr));
            if ((maxAge && Number(maxAge.slice(8)) <= 0) || value === "") {
                jar.delete(name);
            }
            else {
                jar.set(name, value);
            }
        }
    }

    headerFor(urlString) {
        const host = new URL(urlString).host.toLowerCase();
        const jar = this.#hosts.get(host);
        if (!jar || jar.size === 0) {
            return "";
        }
        return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
    }

    hasPrefix(urlString, prefix) {
        const host = new URL(urlString).host.toLowerCase();
        const jar = this.#hosts.get(host);
        if (!jar) {
            return false;
        }
        return [...jar.keys()].some((name) => name.startsWith(prefix));
    }
}

function decodeHtmlEntities(value) {
    const named = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };
    return value.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(amp|lt|gt|quot|apos));/gi, (entity, decimal, hex, name) => decimal
        ? String.fromCodePoint(Number(decimal))
        : hex ? String.fromCodePoint(parseInt(hex, 16)) : named[name.toLowerCase()] ?? entity);
}

function parseAttributes(tag) {
    const attrs = {};
    const pattern = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let match;
    while ((match = pattern.exec(tag)) !== null) {
        const name = match[1].toLowerCase();
        const raw = match[2] ?? match[3] ?? match[4] ?? "";
        attrs[name] = decodeHtmlEntities(raw);
    }
    return attrs;
}

/** Parses the first HTML <form> so the E2E script submits login/consent forms like a browser. */
export function parseHtmlForm(html, pageUrl) {
    const formMatch = /<form\b([^>]*)>([\s\S]*?)<\/form>/i.exec(html);
    if (!formMatch) {
        return null;
    }
    const formAttrs = parseAttributes(formMatch[1]);
    const body = formMatch[2];
    const action = new URL(formAttrs.action || pageUrl, pageUrl).toString();
    const method = (formAttrs.method || "GET").toUpperCase();
    const inputs = [];
    const inputPattern = /<input\b([^>]*)>/gi;
    let match;
    while ((match = inputPattern.exec(body)) !== null) {
        const attrs = parseAttributes(match[1]);
        if (attrs.name) {
            inputs.push({
                name: attrs.name,
                type: (attrs.type || "text").toLowerCase(),
                value: attrs.value ?? ""
            });
        }
    }
    const buttons = [];
    const buttonPattern = /<button\b([^>]*)>/gi;
    while ((match = buttonPattern.exec(body)) !== null) {
        const attrs = parseAttributes(match[1]);
        const type = (attrs.type || "submit").toLowerCase();
        if (type === "submit" && attrs.name) {
            buttons.push({ name: attrs.name, value: attrs.value ?? "" });
        }
    }
    return { action, method, inputs, buttons };
}
