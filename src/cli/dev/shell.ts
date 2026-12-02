function escapeHtml(value: unknown): string {
    return String(value).replace(/[&<>"']/g, (character) => {
        return ({
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            '"': "&quot;",
            "'": "&#39;"
        } as Record<string, string>)[character] ?? character;
    });
}
function jsonForScript(value: unknown): string {
    return (JSON.stringify(value) ?? "null").replace(/</g, "\\u003c");
}
function faviconSecurityHeaders(favicon: ResolvedAppFavicon): Record<string, string> {
    return favicon.contentType === "image/svg+xml"
        ? {
            "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
            "X-Content-Type-Options": "nosniff"
        }
        : { "X-Content-Type-Options": "nosniff" };
}
function faviconHref(favicon: ResolvedAppFavicon): string {
    return `${favicon.routePath}?v=${encodeURIComponent(favicon.hash)}`;
}
import type { IncomingMessage, ServerResponse } from "node:http";
import type { GuestAuth } from "../../auth.js";
import type { ResolvedAppFavicon } from "../../favicon.js";
// `session` is the guest session the page ships with. The client renders with
// it at once. Without it, the client asks the session route.
export function html(title: string, { allowGuestOverride = true, authBaseUrl, clientBundleHash, favicon, requireSignIn = false, session }: {
    /** Lets the client pick a guest identity from `?nook_guest=`, as `nook dev` allows. */
    allowGuestOverride?: boolean;
    authBaseUrl?: string;
    clientBundleHash?: string;
    favicon?: ResolvedAppFavicon | null;
    requireSignIn?: boolean;
    session?: {
        auth: GuestAuth | null;
    } | null;
} = {}): string {
    const faviconTag = favicon
        ? `    <link rel="icon" type="${escapeHtml(favicon.contentType)}" href="${escapeHtml(faviconHref(favicon))}" />\n`
        : "";
    // The hash lets the client notice a rebuild or a redeploy on focus
    // (client/version-watch.ts).
    const clientScriptUrl = `/client.js${clientBundleHash ? `?v=${encodeURIComponent(clientBundleHash)}` : ""}`;
    return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
${faviconTag}    <title>${escapeHtml(title)}</title>
  </head>
  <body>
    <div id="app"></div>
    <script>window.__NOOK_AUTH__ = ${jsonForScript({ allowGuestOverride, authBaseUrl, requireSignIn, ...(session ? { session } : {}) })};</script>
    <script type="module" src="${escapeHtml(clientScriptUrl)}"></script>
  </body>
</html>`;
}
export function wantsHtml(req: IncomingMessage): boolean {
    const accept = String(req.headers.accept ?? "");
    return !accept || accept.includes("text/html");
}
export function isReservedClientShellPath(pathname: string): boolean {
    return (pathname === "/client.js" ||
        pathname === "/favicon.ico" ||
        pathname === "/favicon.svg" ||
        pathname === "/__nook" ||
        pathname.startsWith("/__nook/") ||
        pathname === "/__span" ||
        pathname.startsWith("/__span/") ||
        (pathname.startsWith("/auth/") && pathname !== "/auth/callback"));
}
export function isClientShellRequest(req: IncomingMessage, pathname: string): boolean {
    return req.method === "GET" && wantsHtml(req) && !isReservedClientShellPath(pathname);
}
export function sendFaviconResponse(req: IncomingMessage, res: ServerResponse, favicon: ResolvedAppFavicon, cacheControl: string): void {
    res.writeHead(200, {
        "Cache-Control": cacheControl,
        "Content-Type": favicon.contentType,
        ETag: JSON.stringify(favicon.hash),
        ...faviconSecurityHeaders(favicon)
    });
    res.end(req.method === "HEAD" ? undefined : Buffer.from(favicon.bodyBase64, "base64"));
}
