import { createHash } from "node:crypto";
import { sha256 } from "./artifact/shared.js";
import type { SourceStoreLike } from "./source-store.js";
export const APP_FAVICON_MAX_BYTES: number = 64 * 1024;
const supportedFaviconTypes = new Map<string, {
    contentType: FaviconContentType;
    routePath: FaviconRoutePath;
}>([
    [".svg", { contentType: "image/svg+xml", routePath: "/favicon.svg" }],
    [".ico", { contentType: "image/x-icon", routePath: "/favicon.ico" }]
]);
function escapeXml(value: string): string {
    return value.replace(/[&<>"']/g, (character) => {
        return (({
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            '"': "&quot;",
            "'": "&apos;"
        } as Record<string, string>)[character] ?? character);
    });
}
function firstTitleLetter(title: string): string {
    const [letter] = Array.from(title.trim());
    return (letter || "N").toLocaleUpperCase("en-US");
}
function hueForTitle(title: string): number {
    const digest = createHash("sha256")
        .update(title || "Nook App")
        .digest();
    return (((digest[0] ?? 0) << 8) + (digest[1] ?? 0)) % 360;
}
export type AppFavicon = string;
export type FaviconContentType = "image/svg+xml" | "image/x-icon";
export type FaviconRoutePath = "/favicon.svg" | "/favicon.ico";
export type ResolvedAppFavicon = {
    bodyBase64: string;
    bytes: number;
    contentType: FaviconContentType;
    hash: string;
    routePath: FaviconRoutePath;
    sourcePath: string;
};
export function generateDefaultFaviconSvg({ title }: {
    title: string;
}): string {
    const hue = hueForTitle(title);
    const accentHue = (hue + 36) % 360;
    const glyph = escapeXml(firstTitleLetter(title));
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <defs>
    <linearGradient id="nook-favicon-gradient" x1="12" y1="8" x2="52" y2="56" gradientUnits="userSpaceOnUse">
      <stop stop-color="hsl(${hue} 84% 58%)" />
      <stop offset="1" stop-color="hsl(${accentHue} 82% 44%)" />
    </linearGradient>
  </defs>
  <rect width="64" height="64" rx="16" fill="url(#nook-favicon-gradient)" />
  <circle cx="48" cy="16" r="18" fill="#fff" opacity=".16" />
  <text x="32" y="39" text-anchor="middle" font-family="ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif" font-size="32" font-weight="800" fill="#fff">${glyph}</text>
</svg>
`;
}
function extensionForPath(path: string): string {
    const dot = path.lastIndexOf(".");
    return dot === -1 ? "" : path.slice(dot).toLowerCase();
}
export function validateFaviconPath(path: string): string {
    const rawPath = path.trim();
    if (!rawPath) {
        throw new Error("App favicon path cannot be empty.");
    }
    if (rawPath.startsWith("/") ||
        /^[a-zA-Z]:/.test(rawPath) ||
        rawPath.includes("\\") ||
        rawPath.includes("?") ||
        rawPath.includes("#") ||
        rawPath.includes("\0")) {
        throw new Error(`App favicon path must be a relative app path: ${rawPath}`);
    }
    const parts = rawPath.split("/").filter((part) => part && part !== ".");
    if (parts.length === 0 || parts.some((part) => part === "..")) {
        throw new Error(`App favicon path must stay inside the app: ${rawPath}`);
    }
    const normalized = parts.join("/");
    if (!supportedFaviconTypes.has(extensionForPath(normalized))) {
        throw new Error("App favicon must be an .svg or .ico file.");
    }
    return normalized;
}
function faviconPathFromDefinition(definition: unknown): string | null {
    if (definition === undefined || definition === null) {
        return null;
    }
    if (typeof definition === "string") {
        return validateFaviconPath(definition);
    }
    throw new Error('app({ favicon }) must be a relative .svg or .ico path string.');
}
async function sourceStoreHasFile(sourceStore: SourceStoreLike, path: string, listedFiles?: Set<string>): Promise<boolean> {
    if (sourceStore.hasFile) {
        return sourceStore.hasFile(path);
    }
    const files = listedFiles ?? new Set(await sourceStore.listFiles());
    return files.has(path);
}
async function readSourceBytes(sourceStore: SourceStoreLike, path: string): Promise<Uint8Array> {
    if (sourceStore.readFileBytes) {
        return sourceStore.readFileBytes(path);
    }
    return new TextEncoder().encode(await sourceStore.readFile(path));
}
export async function resolveAppFavicon(app: {
    favicon?: unknown;
}, sourceStore: SourceStoreLike): Promise<ResolvedAppFavicon | null> {
    const listedFiles = new Set(await sourceStore.listFiles());
    const explicitPath = faviconPathFromDefinition(app.favicon);
    const sourcePath = explicitPath ??
        ((await sourceStoreHasFile(sourceStore, "favicon.svg", listedFiles))
            ? "favicon.svg"
            : (await sourceStoreHasFile(sourceStore, "favicon.ico", listedFiles))
                ? "favicon.ico"
                : null);
    if (!sourcePath) {
        return null;
    }
    if (!(await sourceStoreHasFile(sourceStore, sourcePath, listedFiles))) {
        throw new Error(`App favicon file not found: ${sourcePath}`);
    }
    const type = supportedFaviconTypes.get(extensionForPath(sourcePath));
    if (!type) {
        throw new Error("App favicon must be an .svg or .ico file.");
    }
    const bytes = Buffer.from(await readSourceBytes(sourceStore, sourcePath));
    if (bytes.byteLength > APP_FAVICON_MAX_BYTES) {
        throw new Error(`App favicon ${sourcePath} exceeds ${APP_FAVICON_MAX_BYTES} bytes.`);
    }
    return {
        bodyBase64: bytes.toString("base64"),
        bytes: bytes.byteLength,
        contentType: type.contentType,
        hash: sha256(bytes),
        routePath: type.routePath,
        sourcePath
    };
}
