// Breaks one behaviour at a time in dist/, runs the cli-base tests, and expects
// them to fail. Each file is restored afterwards; if a run is interrupted,
// `pnpm build` restores dist/.
//
// Usage, from rebuild/ after `pnpm build`:
//   node tests/cli-base/mutations.mjs tests/cli-base/*.test.ts
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = new URL("../..", import.meta.url).pathname;
const mutations = [
    ["dist/cli.js", "if (appCommands.has(dir))", "if (false)"],
    ["dist/cli/control-api.js", "/^app_[A-Za-z0-9_-]+$/", "/^[A-Za-z0-9_-]+$/"],
    ["dist/cli.js", 'new Set(["--json"])', 'new Set(["--json", "--force"])'],
    ["dist/cli.js", 'if (arg === "--") {\n            break;\n        }', ""],
    ["dist/cli/args.js", 'if (!value || value.startsWith("-")) {', "if (!value) {"],
    ["dist/cli/args.js", "if (optionsWithValues.has(value) && args[index + 1]", "if (args[index + 1]"],
    ["dist/cli/errors.js", "return { detail, hasStructuredReason: detail.length > 0 };", "return { detail, hasStructuredReason: false };"],
    ["dist/cli/errors.js", "...(suggestion ? [suggestion] : [])", "...(false ? [suggestion] : [])"],
    ["dist/cli/errors.js", "text.length > 400", "text.length > 4000"],
    ["dist/cli/credentials.js", 'open(tempPath, "wx", 0o600)', 'open(tempPath, "wx", 0o644)'],
    ["dist/cli/credentials.js", "throw new Error(`Refusing", "return;\n    throw new Error(`Refusing"],
    ["dist/cli/credentials.js", 'error instanceof SyntaxError ? "invalid JSON" : errorMessage(error)', "errorMessage(error)"],
    ["dist/cli/control-api.js", "(url.protocol === \"http:\" && isLocalHostname(url.hostname))", "url.protocol === \"http:\""],
    ["dist/cli/auth-command.js", 'if (body.status === "approved" && body.token) {', 'if (body.status === "approved") {'],
    ["dist/cli/auth-command.js", "const say = json ? console.error : console.log;", "const say = console.log;"],
    ["dist/cli/auth-command.js", "appId: binding?.appId ?? null", "appId: null"],
    ["dist/cli/scaffold.js", 'if (path === "CLAUDE.md" && !existing.includes("@AGENTS.md")) {', 'if (path === "CLAUDE.md") {'],
    ["dist/cli/scaffold.js", "relativeRealPath.startsWith(\"..\") ||", ""],
    ["dist/cli/scaffold.js", 'await execFileAsync("git", ["add", "--", ...writtenPaths], { cwd: targetDir });', 'await execFileAsync("git", ["add", "-A"], { cwd: targetDir });'],
    ["dist/cli/scaffold.js", "if (path === \"README.md\" && existingReadme) {", "if (false) {"],
    ["dist/cli/auth-store.js", "auth.isAuthenticated === false &&", ""],
    ["dist/cli/auth-revision.js", "const maxAttempts = args.maxAttempts ?? 3;", "const maxAttempts = args.maxAttempts ?? 4;"],
    ["dist/cli/command-failure.js", "process.exitCode = 1;", ""],
    ["dist/cli/styles.js", "paths.map(", "[].map("]
];

let survived = 0;
for (const [file, from, to] of mutations) {
    const path = join(root, file);
    const original = readFileSync(path, "utf8");
    if (!original.includes(from)) {
        console.log(`MISSING  ${file}: ${from}`);
        survived += 1;
        continue;
    }
    writeFileSync(path, original.replace(from, to));
    let failed = false;
    try {
        execFileSync(process.execPath, ["--import", "./tests/helpers/guard.ts", "--test", ...process.argv.slice(2)], { cwd: root, stdio: "pipe" });
    }
    catch {
        failed = true;
    }
    finally {
        writeFileSync(path, original);
    }
    console.log(`${failed ? "caught  " : "SURVIVED"} ${file}: ${from.slice(0, 70).replaceAll("\n", "\\n")}`);
    if (!failed) survived += 1;
}
console.log(`${mutations.length - survived}/${mutations.length} mutations caught`);
process.exit(survived ? 1 : 0);
