// `nook build`: artifact files and their JSON shape. No remote calls.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";
import { NOOK_VERSION, makeApp, runNook, workDir } from "./harness.ts";

test("build writes the artifact under the cwd and prints its hashes", async () => {
    const app = makeApp();
    const run = await runNook(["build", app]);
    const out = join(workDir, ".nook/artifacts", `${basename(app)}.json`);
    assert.equal(run.exitCode, 0, run.stderr);
    assert.equal(run.requests.length, 0);
    const envelope = JSON.parse(readFileSync(out, "utf8"));
    assert.deepEqual(Object.keys(envelope).sort(), ["artifact", "artifactHash", "clientBundle", "clientBundleHash", "mediaType"]);
    assert.equal(envelope.mediaType, "application/vnd.nook.artifact+json");
    assert.equal(envelope.artifact.format, "nook.artifact.v2");
    assert.equal(envelope.artifact.createdWith.nook, NOOK_VERSION);
    assert.equal(envelope.artifact.name, "Fixture");
    assert.match(envelope.artifactHash, /^sha256:[0-9a-f]{64}$/);
    assert.match(envelope.clientBundleHash, /^sha256:[0-9a-f]{64}$/);
    const browserCode = Buffer.from(envelope.clientBundle, "base64").toString("utf8");
    for (const name of ["nook", "preact", "tailwindcss"]) {
        const licence = readFileSync(new URL("LICENSE", import.meta.resolve(`${name}/package.json`)), "utf8").trimEnd();
        if (name === "nook") {
            const serverCode = Buffer.from(envelope.artifact.server.source.bundle, "base64").toString("utf8");
            assert.ok(serverCode.includes(licence), "the server bundle includes the full Nook licence");
            assert.equal(licence.split("\n").filter((line) => line.startsWith("Copyright (c)")).length, 2);
        }
        assert.ok(browserCode.includes(licence), `the browser bundle includes the full ${name} licence`);
    }
    assert.equal(run.stdout, [
        `Artifact written to ${out}`,
        `Artifact: ${envelope.artifactHash}`,
        `Client:   ${envelope.clientBundleHash}`,
        ""
    ].join("\n"));
    // Build output lands under the cwd, not the app.
    assert.ok(existsSync(join(workDir, ".nook/build")));
    assert.ok(!existsSync(join(app, ".nook")));
});

test("build --out --json writes there and prints the summary as JSON", async () => {
    const app = makeApp();
    const out = join(workDir, "out/app.json");
    const run = await runNook(["build", app, "--out", out, "--json"]);
    assert.equal(run.exitCode, 0, run.stderr);
    const envelope = JSON.parse(readFileSync(out, "utf8"));
    assert.deepEqual(JSON.parse(run.stdout), {
        artifactHash: envelope.artifactHash,
        artifactPath: out,
        clientBundleHash: envelope.clientBundleHash,
        format: "nook.artifact.v2"
    });
    // The file is the stable (sorted-key) serialization plus a newline.
    assert.ok(readFileSync(out, "utf8").endsWith("}\n"));
});
