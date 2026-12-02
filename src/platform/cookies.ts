// Platform cookies use the __Host- prefix: Secure, Path=/, no Domain, so no app on a sibling subdomain can set or read them.
const NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
const VALUE_PATTERN = /^[A-Za-z0-9._~-]*$/;

function cookieName(name: string): string {
    if (!NAME_PATTERN.test(name)) {
        throw new Error(`Invalid cookie name ${JSON.stringify(name)}.`);
    }
    return `__Host-${name}`;
}

/** A Set-Cookie value for `__Host-<name>`. Append it: `headers.append("set-cookie", hostCookie(...))`. */
export function hostCookie(name: string, value: string, options: { maxAgeSeconds?: number; sameSite?: "Strict" | "Lax"; httpOnly?: boolean } = {}): string {
    if (!VALUE_PATTERN.test(value)) {
        throw new Error("Cookie values must be base64url or another URL-safe token.");
    }
    const parts = [`${cookieName(name)}=${value}`, "Path=/", "Secure", `SameSite=${options.sameSite ?? "Lax"}`];
    if (options.httpOnly !== false) {
        parts.push("HttpOnly");
    }
    if (options.maxAgeSeconds !== undefined) {
        parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`);
    }
    return parts.join("; ");
}

/** A Set-Cookie value that deletes `__Host-<name>`. */
export function clearHostCookie(name: string): string {
    return `${cookieName(name)}=; Path=/; Secure; SameSite=Lax; HttpOnly; Max-Age=0`;
}

/** The value of `__Host-<name>` in the request, or null, also when the request carries two of them: one may be planted. */
export function readHostCookie(request: Request, name: string): string | null {
    const wanted = cookieName(name);
    const values = (request.headers.get("cookie") ?? "").split(";").flatMap((pair) => {
        const separator = pair.indexOf("=");
        return separator !== -1 && pair.slice(0, separator).trim() === wanted ? [pair.slice(separator + 1).trim()] : [];
    });
    return values.length === 1 && values[0] && VALUE_PATTERN.test(values[0]) ? values[0] : null;
}

/**
 * The check every cookie-authenticated route runs before acting: the browser says the request comes from `origin` itself.
 * `Sec-Fetch-Site: same-origin` is required. `Origin` must equal `origin` when present; browsers omit it on same-origin GET and HEAD,
 * so for those two methods its absence is accepted, since `Sec-Fetch-Site` cannot be set by a page.
 */
export function isSameOriginRequest(request: Request, origin: string): boolean {
    if (request.headers.get("sec-fetch-site") !== "same-origin") {
        return false;
    }
    const requestOrigin = request.headers.get("origin");
    if (requestOrigin === null) {
        return request.method === "GET" || request.method === "HEAD";
    }
    return requestOrigin === origin;
}
