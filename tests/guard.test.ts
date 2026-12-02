import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { BlockedNetworkError, blockedTargets, openedUrls, tempRoot } from "./helpers/guard.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("HOME is a temp dir and NOOK_* is scrubbed", () => {
    assert.ok(homedir().startsWith(tempRoot));
    assert.deepEqual(Object.keys(process.env).filter((key) => key.startsWith("NOOK_")), []);
});

test("fetch to a remote host is blocked", async () => {
    await assert.rejects(fetch("https://example.com/v1/apps"), BlockedNetworkError);
    assert.deepEqual(blockedTargets.splice(0), ["https://example.com/v1/apps"]);
});

test("a test file fails when it reaches for a remote host, even if the attempt is caught", async () => {
    const run = async (body: string) => {
        const file = join(tempRoot, `guard-fixture-${Math.random().toString(36).slice(2)}.mjs`);
        writeFileSync(file, `import { test } from "node:test";\ntest("fixture", async () => {\n${body}\n});\n`);
        return promisify(execFile)(process.execPath, ["--import", join(root, "tests/helpers/guard.ts"), file], { cwd: tempRoot })
            .then(({ stdout, stderr }) => ({ code: 0, output: stdout + stderr }))
            .catch((error: { code: number; stdout: string; stderr: string }) => ({ code: error.code, output: error.stdout + error.stderr }));
    };
    const control = await run("await Promise.resolve();");
    assert.equal(control.code, 0, control.output);
    for (const attempt of [
        'await fetch("https://example.com/").catch(() => undefined);',
        'const net = await import("node:net"); try { net.connect(443, "example.com"); } catch {}'
    ]) {
        const blocked = await run(attempt);
        assert.equal(blocked.code, 1, blocked.output);
        assert.match(blocked.output, /Test guard blocked network calls to: (https:\/\/)?example\.com/);
    }
});

test("browser openers are recorded, not run", async () => {
    await promisify(execFile)("xdg-open", ["https://example.invalid/approve"]);
    assert.equal(openedUrls.at(-1), "https://example.invalid/approve");
});

test("git outside the temp dir is blocked", async () => {
    await assert.rejects(promisify(execFile)("git", ["status"], { cwd: root }), /Test guard blocked git/);
});
