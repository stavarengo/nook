import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { USAGE_OUTPUT, makeTempDir, rebuildRoot, runNook } from "./helpers.ts";

const docsDir = join(rebuildRoot, "docs");
const pageNames = readdirSync(docsDir).filter((file) => file.endsWith(".md")).map((file) => file.slice(0, -3)).sort();

describe("nook docs", () => {
    test("with no page, lists every page in docs/ with its title and where the files are", async () => {
        const run = await runNook(["docs"], { cwd: makeTempDir() });
        assert.equal(run.code, 0);
        for (const name of pageNames) {
            const title = /^# (.+)$/m.exec(readFileSync(join(docsDir, `${name}.md`), "utf8"))![1];
            assert.match(run.stdout, new RegExp(`^  ${name} +${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
        }
        assert.ok(run.stdout.includes(`The same pages as files: ${docsDir}`));
    });

    test("prints a page byte for byte, with or without .md", async () => {
        for (const arg of ["cli", "cli.md"]) {
            const run = await runNook(["docs", arg], { cwd: makeTempDir() });
            assert.equal(run.code, 0);
            assert.equal(run.stdout, readFileSync(join(docsDir, "cli.md"), "utf8"));
        }
    });

    test("an unknown page fails and names the pages there are", async () => {
        const run = await runNook(["docs", "nope"], { cwd: makeTempDir() });
        assert.equal(run.code, 1);
        assert.equal(run.stderr, `No documentation page "nope". Pages: ${pageNames.join(", ")}.\n`);
    });

    test("two page names are a usage error", async () => {
        const run = await runNook(["docs", "cli", "app-api"], { cwd: makeTempDir() });
        assert.equal(run.code, 1);
        assert.equal(run.stdout, USAGE_OUTPUT);
    });
});
