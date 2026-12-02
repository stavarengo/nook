// Preloaded into CLI processes after tests/helpers/guard.ts. It answers fetch calls to
// https://*.example.test from the nook server on 127.0.0.1:APPS_TEST_PORT, with the Host
// header the URL names, as the proxy in front of a real server would. Anything else goes on to the guard.
import { request } from "node:http";

const port = Number(process.env.APPS_TEST_PORT);
const guarded = globalThis.fetch;

globalThis.fetch = async (input, init) => {
    const original = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(original.url);
    if (url.protocol !== "https:" || !url.hostname.endsWith(".example.test") || !port) {
        return guarded(input, init);
    }
    const body = original.body ? Buffer.from(await original.arrayBuffer()) : undefined;
    const headers: Record<string, string> = Object.fromEntries(original.headers);
    headers.host = url.host;
    return new Promise<Response>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port, path: `${url.pathname}${url.search}`, method: original.method, headers, agent: false }, (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("error", reject);
            res.on("end", () => {
                const responseHeaders = new Headers();
                for (const [name, value] of Object.entries(res.headers)) {
                    for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
                        responseHeaders.append(name, item);
                    }
                }
                const status = res.statusCode ?? 500;
                resolve(new Response(status === 204 || status === 304 ? null : Buffer.concat(chunks), { status, headers: responseHeaders }));
            });
        });
        req.on("error", reject);
        original.signal.addEventListener("abort", () => req.destroy(original.signal.reason instanceof Error ? original.signal.reason : new Error("Aborted.")), { once: true });
        req.end(body);
    });
};
