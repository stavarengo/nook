import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { documentationFiles, root } from "./doc-files.mjs";

// Checks the tarball given as the argument, or packs one when there is none.
const given = process.argv[2] && resolve(process.argv[2]);
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
// Whatever else sits in a checkout, such as local settings, credentials or keys, is untracked or ignored, so it fails here whatever it is called.
const tracked = new Set(execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0"));
mkdirSync(join(root, "tmp"), { recursive: true });
const work = mkdtempSync(join(root, "tmp/packed-docs."));
try {
    if (!given) execFileSync("pnpm", ["pack", "--pack-destination", work], { cwd: root });
    const tarball = given ?? join(work, `nook-${version}.tgz`);
    const entries = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" }).split("\n").filter(Boolean);
    const untracked = entries.filter((entry) => {
        const path = entry.replace(/^package\//, "");
        return path === entry || !(path.startsWith("dist/") || tracked.has(path));
    });
    assert.deepEqual(untracked, [], "Every file in the package must be tracked by git or built into dist/.");
    execFileSync("tar", ["-xzf", tarball, "-C", work]);
    const unpacked = join(work, "package");
    accessSync(join(unpacked, "dist/cli.js"), constants.R_OK);
    const cliVersion = execFileSync(process.execPath, ["bin/nook.js", "--version"], { cwd: unpacked, encoding: "utf8" }).trim();
    assert.equal(cliVersion, version, "The unpacked CLI must print the release version.");
    for (const file of ["deploy/compose.yml", "deploy/.env.example"]) accessSync(join(unpacked, file), constants.R_OK);
    for (const file of ["scripts/backup-volume", "scripts/restore-volume"]) accessSync(join(unpacked, file), constants.X_OK);
    const pages = documentationFiles(unpacked);
    assert.deepEqual(pages.map(page => page.path).sort(), documentationFiles().map(page => page.path).sort(), "The tarball must include all the documentation.");
    execFileSync(process.execPath, [join(root, "scripts/check-links.mjs"), unpacked], { stdio: "inherit" });

    const releaseNumber = /(?:\bnook[-:@ ]v?|releases\/download\/v|\b(?:release|version)\s*[:=]?\s*[`'"]?v?|^v?)(\d+\.\d+\.\d+(?:-[\w.-]+)?)(?!\d|\.\d)/gim;
    const imageTag = /(?:\bghcr\.io\/stavarengo\/nook:|\bimage tag\s+[`'"]?)(\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?)(?!\d|\.\d)/gi;
    const minor = version.split(".").slice(0, 2).join(".");
    for (const { path, text } of pages) {
        for (const [, tag] of text.matchAll(imageTag)) {
            assert.ok(tag === minor || tag === version, `${path} refers to image tag ${tag}, expected ${minor} or ${version}.`);
        }
        for (const [, number] of text.replaceAll(".tgz", "").matchAll(releaseNumber)) {
            assert.equal(number, version, `${path} refers to release ${number}, but package.json specifies ${version}.`);
        }
    }
    console.log(`Checked the contents, links and release numbers in ${pages.length} pages unpacked from nook-${version}.tgz.`);
}
finally {
    rmSync(work, { recursive: true, force: true });
}
