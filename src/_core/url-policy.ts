/** Exact loopback hosts accepted by WHATWG URL consumers in local-only flows. */
export function isExactLoopbackHostname(hostname: string): boolean {
    return (hostname === "localhost" ||
        hostname === "127.0.0.1" ||
        hostname === "::1" ||
        hostname === "[::1]");
}
