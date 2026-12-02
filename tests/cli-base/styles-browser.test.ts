import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { openUrlInBrowser } from "../../dist/cli/browser.js";
import { compileClientStyles } from "../../dist/cli/styles.js";
import { openedUrls } from "../helpers/guard.ts";

describe("compileClientStyles", () => {
    const files: Record<string, string> = {
        "client/index.tsx": 'export const App = () => <main className="flex p-4 text-red-500">hi</main>;',
        "client/theme": 'const accent = "underline";',
        "server/index.ts": 'const unused = "grid";'
    };
    const store = {
        listFiles: async () => Object.keys(files),
        readFile: async (path: string) => files[path] ?? ""
    };

    test("emits utilities used by the given client files and nothing from other files", async () => {
        const css = await compileClientStyles(store, ["client/index.tsx", "client/theme"]);
        assert.match(css, /\.flex\s*\{\s*display: flex;/);
        assert.match(css, /\.p-4\s*\{/);
        assert.match(css, /\.text-red-500\s*\{/);
        assert.match(css, /\.underline\s*\{\s*text-decoration-line: underline;/);
        assert.doesNotMatch(css, /\.grid\s*\{/);
    });

    test("an empty file list still yields the base stylesheet", async () => {
        const css = await compileClientStyles(store, []);
        assert.match(css, /tailwindcss/);
        assert.doesNotMatch(css, /\.flex\s*\{/);
    });
});

describe("openUrlInBrowser", () => {
    test("hands the URL to the platform's opener", async () => {
        await openUrlInBrowser("https://example.com/cli/verify?code=ABCD");
        assert.equal(openedUrls.at(-1), "https://example.com/cli/verify?code=ABCD");
    });
});
