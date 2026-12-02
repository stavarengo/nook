import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { makeTempDir, runNook } from "./helpers.ts";

describe("run-many", () => {
    for (const [args, message] of [
        [["--count", "0"], '--count got "0". Pass a positive whole number, for example --count 20.'],
        [["--base-port", "0"], '--base-port got "0". Pass a positive whole number, for example --base-port 4000.'],
        [["--base-port", "70000"], "--base-port 70000 is outside the TCP port range. Pick a base port from 1 through 65535."],
        [["--base-port", "65530", "--count", "10"], "--base-port 65530 plus --count 10 runs past port 65535, the top of the TCP port range. Use --count 6 or less, or pick a lower --base-port."]
    ] as const) {
        test(`run-many ${args.join(" ")} is refused before any server starts`, async () => {
            const run = await runNook(["run-many", ...args], { cwd: makeTempDir() });
            assert.deepEqual(run, { code: 1, signal: null, stdout: "", stderr: `${message}\n` });
        });
    }

    test("starts one app per port, lists their URLs, serves them, and stops on SIGTERM", async () => {
        const cwd = makeTempDir();
        assert.equal((await runNook(["new", "app", "--no-git"], { cwd })).code, 0);
        // Below Linux's ephemeral range, so outgoing connections cannot hold these ports.
        const basePort = 20_000 + Math.floor(Math.random() * 12_000);
        const urls = [`http://127.0.0.1:${basePort}`, `http://127.0.0.1:${basePort + 1}`];
        const expected = `Started 2 Nook apps:\n${urls.join("\n")}\n`;
        let served: number[] = [];
        const run = await runNook(["run-many", "app", "--count", "2", "--base-port", String(basePort)], {
            cwd,
            timeoutMs: 60_000,
            onStdout: (stdout, kill) => {
                if (stdout !== expected) return;
                Promise.all(urls.map(async (url) => (await fetch(url, { headers: { accept: "text/html" } })).status))
                    .then((statuses) => { served = statuses; }, () => { served = [-1]; })
                    .finally(() => kill("SIGTERM"));
            }
        });
        assert.equal(run.stdout, expected);
        assert.deepEqual(served, [200, 200]);
        assert.equal(run.code, 0);
    });
});
