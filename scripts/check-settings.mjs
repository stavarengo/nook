// Fails when the code or the deploy files read a setting that docs/configuration.md does not document,
// or when a page names a setting that nothing reads.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { documentationFiles, report, root } from "./doc-files.mjs";

// Names that look like settings and are not: constants and template placeholders.
const NOT_SETTINGS = new Set(["NOOK_VERSION", "NOOK_CONFIG_FILE", "NOOK_CLI_COMMAND"]);
// Names ending in an underscore are globals the page sets for the client, or a prefix in help text, such as NOOK_LIMIT_.
const NAME = /\b(?:NOOK|TRAEFIK)_[A-Z0-9_]+/g;

function walk(dir) {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]);
}

function namesIn(paths) {
    const found = new Map();
    for (const path of paths) {
        for (const name of readFileSync(path, "utf8").match(NAME) ?? []) {
            if (!name.endsWith("_") && !NOT_SETTINGS.has(name) && !found.has(name)) found.set(name, path.slice(root.length));
        }
    }
    return found;
}

const deployFiles = readdirSync(join(root, "deploy")).map((name) => join(root, "deploy", name));
const read = namesIn([...walk(join(root, "src")), ...deployFiles, join(root, "Dockerfile")]);
const known = new Map([...read, ...namesIn(walk(join(root, "scripts")))]);
const reference = readFileSync(join(root, "docs/configuration.md"), "utf8");

const failures = [];
for (const [name, path] of read) {
    if (!reference.includes(`\`${name}\``)) {
        failures.push(`${name} is read in ${path} but docs/configuration.md does not document it. Add it there with its default and meaning.`);
    }
}
for (const { path, text } of documentationFiles()) {
    text.split("\n").forEach((line, index) => {
        for (const name of line.match(NAME) ?? []) {
            if (!name.endsWith("_") && !NOT_SETTINGS.has(name) && !known.has(name)) {
                failures.push(`${path}:${index + 1}: ${name} is not read by src/, deploy/, the Dockerfile or scripts/. Remove it or correct the name.`);
            }
        }
    });
}
// An operator of the compose stack can set every server setting only if compose passes it through to the container.
const compose = readFileSync(join(root, "deploy/compose.yml"), "utf8");
const serverSettings = reference.split("\n## ").filter((section) => /^(Server settings|Limits)\n/.test(section)).join("\n");
if (!serverSettings.includes("NOOK_PUBLIC_URL") || !serverSettings.includes("NOOK_LIMIT_FILE_BYTES")) {
    failures.push("docs/configuration.md no longer has the Server settings and Limits sections this check reads. Update scripts/check-settings.mjs with their new headings.");
}
for (const [, name] of serverSettings.matchAll(/^\| `(NOOK_[A-Z0-9_]+)` \|/gm)) {
    if (!new RegExp(`^\\s+- ${name}(=|$)`, "m").test(compose)) {
        failures.push(`${name} is a server setting, but deploy/compose.yml does not pass it to the container. Add it to the environment of the nook service.`);
    }
}
report(failures,`All ${read.size} settings read by the code are documented, and every setting the docs name exists.`);
