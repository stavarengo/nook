import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SELF = "scripts/check-names.mjs";
const isDocs = (path) => path === "README.md" || path === "STATUS.md" || path.startsWith("docs/") || path.startsWith("templates/") || path.startsWith("skills/");
const isProject = (path) => path !== SELF && path !== "pnpm-lock.yaml" && !path.startsWith(".github/");
const word = (pattern, advice) => ({ pattern, advice });
const vocabulary = [
    word(/\banonymous\b/i, "Say guest for a visitor without an account, and a request without a credential for one that carries none"),
    word(/claimed|claim[ -]?token/i, "There is one kind of artifact and no claiming. For the fields of an identity token, say claims"),
    word(/deploy[ _-]?watch|watchForNewDeploy/i, "The browser watches for a new app version"),
    word(/deploy[ _-]?api/i, "Say control API for the server API and NOOK_API for the CLI setting"),
    word(/\bdeploy (?:list|archive|restore|terminate)\b/i, "Manage apps with nook apps"),
    word(/deploy_state|nook\/v0\b/i, "Use app_state for an app database and owners/ for file keys"),
    word(/deployTarget|anonymous-source|interpreter runtime/i, "An artifact has no deploy target"),
    word(/(?<!self-)\bhosted\b/i, "Say the server, a deployed app, or an app on a server"),
    word(/control[ -]?plane/i, "Say the control API"),
    word(/broker/i, "Say the sign-in service, or relayed for messages the server passes on for an action"),
    word(/\beditions?\b/i, "There is one server. Say another implementation of these interfaces"),
    word(/\blegacy|older API/i, "Say what the code does now, such as an unindexed database call"),
    word(/deploy(?:ment)?[ _-]?ids?\b/i, "Say app id: the id the server gives an app"),
    word(/\bsetDeployState\b|\bdeploy (?:state|binding|lookup)\b|\bdeploy\.(?:appId|url|slug)\b|\bdeploy:\s*AppDescription\b/i, "Say app for the record, app binding for nook.json, and database state for an app's rows"),
    word(/\bclaim\s*:\s*mutation\b/, "Name a mutation for what it does"),
    word(/\bInspectPublicManifest\b|\bInspectPolicy\s*=.*["']redacted["']/, "Inspection returns the full manifest to an authorized caller"),
    word(/\bdep_/, "App ids start with app_"),
    word(/developer[ -]?(?:auth|credential|token)|\bdevelopers?\b/i, "Say owner for the person who deploys, and an owner's credential, a CLI sign-in or a token for what the CLI sends"),
    word(/object[ -]?stor(?:age|e)/i, "Say file storage, a stored file, or the file store"),
    word(/\bledger\b|\bdashboard\b|free[ -](?:tier|only)|release channel/i, "Name the server's own parts: the storage quota, the console, the app runtime")
];
// A line joined to the next one without its comment marker, so a phrase a wrapped comment split still matches.
const joinedWithNext = (lines, index) => index + 1 < lines.length ? `${lines[index].trimEnd()} ${lines[index + 1].replace(/^\s*(?:\/\/+|\*|#)?\s*/, "")}` : null;
function attributionLines({ path, lines }) {
    let inLicence = false;
    return lines.map((line) => {
        if ((path === "LICENSE" || path === "templates/todo/README.md") && line === "Copyright (c) 2026 Lakebed contributors") return "";
        if (path === "README.md") {
            if (/^#{1,2} /.test(line)) inLicence = line === "## Licence";
            if (inLicence) return line.replace("[Lakebed](https://lakebed.dev)", "").replace("Lakebed contributors", "");
        }
        return line;
    });
}

const rules = [
    {
        pattern: /lakebed/i,
        applies: (path) => path !== SELF,
        lines: attributionLines,
        checkPath: true,
        problem: "the upstream project name outside its attribution",
        advice: "Keep the upstream credit in LICENSE, the README licence section, and the starter notice"
    },
    {
        pattern: /\bnook\.(?:dev|app)\b/i,
        applies: (path) => path !== SELF,
        problem: "a domain Nook does not own",
        advice: "Use a reserved name such as example.com or a .test host instead"
    },
    {
        pattern: /google/i,
        applies: (path) => path.startsWith("src/") || isDocs(path),
        problem: "a sign-in provider name in src/, templates/ or the docs",
        advice: "Take the provider from the identity token or the configuration instead, and in the docs describe sign-in on this server"
    },
    {
        pattern: /\b(?:npx|npm\s+(?:i|install)(?:\s+(?:-g|--global))?)\s+["']?nook\b(?![-/])/i,
        applies: (path) => path !== SELF,
        problem: "a command that fetches the unrelated nook package by name from the npm registry",
        advice: "Say nook, and install the CLI as docs/self-hosting.md shows"
    },
    {
        pattern: /\bhosted platform\b|\bclaim(?:s|ed|ing|able)?\b(?!, damages or other liability\b)|\banonymous deploy|\bfree[ -](?:tier|only)\b/i,
        applies: isDocs,
        problem: "a word for a service Nook is not, in the docs",
        advice: "Describe the self-hosted server as it is. For the fields of a token, say fields"
    },
    ...vocabulary.map(({ pattern, advice }) => ({
        pattern,
        applies: isProject,
        checkPath: true,
        problem: `a word Nook does not use (${pattern.source})`,
        advice
    }))
];
const root = fileURLToPath(new URL("..", import.meta.url));

function walk(dir) {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        return entry.isDirectory() ? walk(path) : [path];
    });
}

const repositoryFiles = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter(Boolean)
    .map((path) => join(root, path));
const dist = join(root, "dist");
const files = [...new Set([...repositoryFiles, ...(existsSync(dist) ? walk(dist) : [])])]
    .filter((path) => existsSync(path) && statSync(path).isFile())
    .map((path) => ({ lines: readFileSync(path, "utf8").split("\n"), path: relative(root, path).split(sep).join("/") }));

let failed = false;
for (const rule of rules) {
    const hits = [];
    for (const file of files) {
        if (rule.checkPath) {
            const words = file.path.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[./_-]+/g, " ");
            if (rule.pattern.test(file.path) || rule.pattern.test(words)) hits.push(file.path);
        }
        if (!rule.applies(file.path)) continue;
        const lines = rule.lines ? rule.lines(file) : file.lines;
        for (const [index, line] of lines.entries()) {
            if (rule.pattern.test(line)) {
                hits.push(`${file.path}:${index + 1}: ${line.trim().slice(0, 200)}`);
                continue;
            }
            const joined = joinedWithNext(lines, index);
            if (joined !== null && rule.pattern.test(joined) && !rule.pattern.test(lines[index + 1])) {
                hits.push(`${file.path}:${index + 1}-${index + 2}: ${joined.trim().slice(0, 200)}`);
            }
        }
    }
    if (hits.length > 0) {
        failed = true;
        console.error(`Found ${rule.problem} in ${hits.length} place${hits.length === 1 ? "" : "s"}. ${rule.advice}:`);
        for (const hit of hits) console.error(`  ${hit}`);
    }
}
if (failed) process.exit(1);
console.log(`No forbidden names in ${files.length} files.`);
