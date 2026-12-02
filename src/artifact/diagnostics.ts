// Compile-time diagnostics shared by the artifact builder and the artifact
// validator.
const endpointMethodPattern = /^[A-Z0-9!#$%&'*+.^_`|~-]+$/;
export type Diagnostic = {
    file: string;
    message: string;
};
export const schemaNamePattern: RegExp = /^[A-Za-z][A-Za-z0-9_]*$/;
export function diagnostic(file: string, message: string): Diagnostic {
    return { file, message };
}
/**
 * Quote an untrusted artifact value for a diagnostic. A built artifact is JSON
 * on the wire, but validation also runs on in-process values, where a BigInt
 * makes JSON.stringify throw and a Symbol makes template interpolation throw.
 * A diagnostic must never crash the validator it is describing.
 */
export function describeValue(value: unknown): string {
    if (typeof value === "string") {
        return JSON.stringify(value);
    }
    if (typeof value === "bigint") {
        return `${value}n`;
    }
    if (typeof value === "symbol" || typeof value === "function") {
        return typeof value;
    }
    // JSON.stringify turns NaN and Infinity into "null", which would report a
    // value the caller never passed.
    if (typeof value === "number" && !Number.isFinite(value)) {
        return String(value);
    }
    try {
        return JSON.stringify(value) ?? String(value);
    }
    catch {
        return "a value Nook cannot read";
    }
}
function isReservedEndpointPath(path: string): boolean {
    return (path === "/" ||
        path === "/index.html" ||
        path === "/client.js" ||
        path === "/auth/callback" ||
        path.startsWith("/auth/") ||
        path === "/__nook" ||
        path.startsWith("/__nook/") ||
        path === "/__span" ||
        path.startsWith("/__span/"));
}
export function validateEndpointRoute({ method, path }: {
    method: unknown;
    path: unknown;
}, diagnosticPath: string, diagnostics: Diagnostic[]): void {
    if (typeof method !== "string" || !endpointMethodPattern.test(method)) {
        diagnostics.push(diagnostic(diagnosticPath, `Endpoint method ${describeValue(method)} is not an HTTP method. Use an uppercase name like GET or POST.`));
    }
    if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") || path.includes("\\") || path.includes("?") || path.includes("#")) {
        diagnostics.push(diagnostic(diagnosticPath, `Endpoint path ${describeValue(path)} is not usable. Write an absolute app path like /webhooks/stripe, with no query, fragment, or backslash.`));
        return;
    }
    if (isReservedEndpointPath(path)) {
        diagnostics.push(diagnostic(diagnosticPath, `Endpoint path ${describeValue(path)} is reserved by Nook. Use an app path such as /api/events instead.`));
    }
}
