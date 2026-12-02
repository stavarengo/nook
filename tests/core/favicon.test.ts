import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { APP_FAVICON_MAX_BYTES, generateDefaultFaviconSvg, resolveAppFavicon, validateFaviconPath } from "../../dist/favicon.js";
import type { SourceStoreLike } from "../../dist/source-store.js";

function expectedSvg(hue: number, glyph: string): string {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <defs>
    <linearGradient id="nook-favicon-gradient" x1="12" y1="8" x2="52" y2="56" gradientUnits="userSpaceOnUse">
      <stop stop-color="hsl(${hue} 84% 58%)" />
      <stop offset="1" stop-color="hsl(${(hue + 36) % 360} 82% 44%)" />
    </linearGradient>
  </defs>
  <rect width="64" height="64" rx="16" fill="url(#nook-favicon-gradient)" />
  <circle cx="48" cy="16" r="18" fill="#fff" opacity=".16" />
  <text x="32" y="39" text-anchor="middle" font-family="ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif" font-size="32" font-weight="800" fill="#fff">${glyph}</text>
</svg>
`;
}

function hue(title: string): number {
    const digest = createHash("sha256").update(title).digest();
    return (((digest[0] ?? 0) << 8) + (digest[1] ?? 0)) % 360;
}

type StoreOptions = { bytes?: boolean; hasFile?: (path: string) => boolean };
function store(files: Record<string, string | Uint8Array>, options: StoreOptions = {}): SourceStoreLike & { reads: string[] } {
    const reads: string[] = [];
    const toBytes = (value: string | Uint8Array) => typeof value === "string" ? new TextEncoder().encode(value) : value;
    return {
        reads,
        ...(options.hasFile ? { hasFile: options.hasFile } : {}),
        async listFiles() { return Object.keys(files); },
        async readFile(path) {
            reads.push(`text:${path}`);
            const value = files[path];
            if (value === undefined) throw new Error(`missing ${path}`);
            return typeof value === "string" ? value : new TextDecoder().decode(value);
        },
        ...(options.bytes ? {
            async readFileBytes(path: string) {
                reads.push(`bytes:${path}`);
                const value = files[path];
                if (value === undefined) throw new Error(`missing ${path}`);
                return toBytes(value);
            }
        } : {})
    };
}

const sha256 = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

test("the default favicon is a gradient tile with the title's first letter", () => {
    assert.equal(APP_FAVICON_MAX_BYTES, 65536);
    assert.equal(hue("Todo"), 308);
    assert.equal(hue("Nook App"), 96);
    assert.equal(generateDefaultFaviconSvg({ title: "Todo" }), expectedSvg(308, "T"));
    assert.equal(generateDefaultFaviconSvg({ title: "" }), expectedSvg(96, "N"));
    assert.equal(generateDefaultFaviconSvg({ title: "   " }), expectedSvg(hue("   "), "N"));
});

test("the default favicon upper-cases and escapes the glyph", () => {
    assert.equal(generateDefaultFaviconSvg({ title: "  émile" }), expectedSvg(hue("  émile"), "É"));
    assert.equal(generateDefaultFaviconSvg({ title: "😀 party" }), expectedSvg(hue("😀 party"), "😀"));
    const escapes: [string, string][] = [["<b>", "&lt;"], [">", "&gt;"], ["&co", "&amp;"], ['"q"', "&quot;"], ["'s", "&apos;"]];
    for (const [title, glyph] of escapes) {
        assert.equal(generateDefaultFaviconSvg({ title }), expectedSvg(hue(title), glyph));
    }
});

test("validateFaviconPath normalizes relative app paths", () => {
    assert.equal(validateFaviconPath(" icons/fav.svg "), "icons/fav.svg");
    assert.equal(validateFaviconPath("./a/./b.ICO"), "a/b.ICO");
    assert.equal(validateFaviconPath("a//b.svg"), "a/b.svg");
});

test("validateFaviconPath rejects paths outside the app or of another type", () => {
    for (const path of ["", "   "]) {
        assert.throws(() => validateFaviconPath(path), { message: "App favicon path cannot be empty." });
    }
    for (const path of ["/abs.svg", "C:icon.svg", "a\\b.svg", "a.svg?x", "a.svg#x", "a\0.svg"]) {
        assert.throws(() => validateFaviconPath(path), { message: `App favicon path must be a relative app path: ${path}` });
    }
    for (const path of ["../x.svg", "a/../../x.svg", ".", "./"]) {
        assert.throws(() => validateFaviconPath(path), { message: `App favicon path must stay inside the app: ${path}` });
    }
    for (const path of ["icon.png", "icon", "svg"]) {
        assert.throws(() => validateFaviconPath(path), { message: "App favicon must be an .svg or .ico file." });
    }
});

test("resolveAppFavicon returns null when there is no favicon", async () => {
    assert.equal(await resolveAppFavicon({}, store({ "index.ts": "" })), null);
    assert.equal(await resolveAppFavicon({ favicon: null }, store({})), null);
});

test("resolveAppFavicon finds favicon.svg before favicon.ico", async () => {
    const svg = "<svg/>";
    const resolved = await resolveAppFavicon({}, store({ "favicon.ico": "ico", "favicon.svg": svg }));
    const bytes = new TextEncoder().encode(svg);
    assert.deepEqual(resolved, {
        bodyBase64: Buffer.from(svg).toString("base64"),
        bytes: bytes.byteLength,
        contentType: "image/svg+xml",
        hash: sha256(bytes),
        routePath: "/favicon.svg",
        sourcePath: "favicon.svg"
    });
});

test("resolveAppFavicon reads binary icons through readFileBytes", async () => {
    const icon = new Uint8Array([0, 0, 1, 0, 255, 254]);
    const source = store({ "favicon.ico": icon }, { bytes: true });
    const resolved = await resolveAppFavicon({}, source);
    assert.deepEqual(resolved, {
        bodyBase64: Buffer.from(icon).toString("base64"),
        bytes: 6,
        contentType: "image/x-icon",
        hash: sha256(icon),
        routePath: "/favicon.ico",
        sourcePath: "favicon.ico"
    });
    assert.deepEqual(source.reads, ["bytes:favicon.ico"]);
});

test("resolveAppFavicon uses an explicit path and asks hasFile when the store has it", async () => {
    const explicit = await resolveAppFavicon({ favicon: "./brand/logo.svg" }, store({ "brand/logo.svg": "<svg/>", "favicon.svg": "x" }));
    assert.equal(explicit?.sourcePath, "brand/logo.svg");
    assert.equal(explicit?.routePath, "/favicon.svg");
    const unlisted = store({ "favicon.svg": "<svg/>" }, { hasFile: () => false });
    assert.equal(await resolveAppFavicon({}, unlisted), null);
});

test("resolveAppFavicon reports a bad definition, a missing file and an oversized icon", async () => {
    await assert.rejects(resolveAppFavicon({ favicon: 5 }, store({})), { message: "app({ favicon }) must be a relative .svg or .ico path string." });
    await assert.rejects(resolveAppFavicon({ favicon: "logo.png" }, store({})), { message: "App favicon must be an .svg or .ico file." });
    await assert.rejects(resolveAppFavicon({ favicon: "brand/logo.svg" }, store({})), { message: "App favicon file not found: brand/logo.svg" });
    const max = new Uint8Array(APP_FAVICON_MAX_BYTES);
    assert.equal((await resolveAppFavicon({}, store({ "favicon.ico": max }, { bytes: true })))?.bytes, 65536);
    const over = new Uint8Array(APP_FAVICON_MAX_BYTES + 1);
    await assert.rejects(resolveAppFavicon({}, store({ "favicon.ico": over }, { bytes: true })), { message: "App favicon favicon.ico exceeds 65536 bytes." });
});
