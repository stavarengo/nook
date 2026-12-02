// Fails when docs/cli.md misses a line or a flag of the CLI's help, when a page shows a `nook` command
// that the help does not allow, or when a page names a `nook docs` page that does not exist.
// Runs the built CLI, so it needs `pnpm build` first.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { documentationFiles, lines, report, root } from "./doc-files.mjs";

const GLOBAL_FLAGS = new Set(["--help", "-h"]);

function help(args) {
    return execFileSync(process.execPath, [join(root, "bin/nook.js"), ...args], { cwd: root, encoding: "utf8" });
}

/** A usage line without its comment, with single spaces. */
function normalize(line) {
    return line.replace(/^\s*Usage:\s*/, "").replace(/\s+#.*$/, "").trim().replace(/\s+/g, " ");
}

function parseUsage(line) {
    const tokens = line.split(" ");
    const words = [];
    while (tokens.length && /^[a-z][a-z-]*$/.test(tokens[0])) words.push(tokens.shift());
    const flags = new Map();
    let slots = 0;
    for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index];
        const flag = /^[[(]*(--[a-z-]+)(.*)$/.exec(token);
        if (flag) {
            const next = tokens[index + 1];
            const takesValue = !/[\])]$/.test(flag[2]) && next !== undefined && !/^[[(]*-/.test(next) && next !== "|";
            flags.set(flag[1], takesValue);
            if (takesValue) index += 1;
        }
        else if (token !== "|") {
            slots += 1;
        }
    }
    return { line, words, flags, slots };
}

const usages = [help(["help"]), help(["admin", "--help"]), help(["serve", "--help"])]
    .flatMap((text) => text.split("\n"))
    .filter((line) => /^\s*(Usage:\s*)?nook\s/.test(line))
    .map(normalize);
const grammar = [...new Set(usages)].map(parseUsage);

const failures = [];
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
if (help(["--version"]).trim() !== version) failures.push(`nook --version must print ${version} from package.json.`);
const cliPage = readFileSync(join(root, "docs/cli.md"), "utf8");
const cliLines = lines(cliPage);
const documented = new Set(cliLines.filter((entry) => entry.fence !== null).map((entry) => normalize(entry.line)));
const prose = cliLines.filter((entry) => entry.fence === null).map((entry) => entry.line).join("\n");
for (const usage of grammar) {
    if (!documented.has(usage.line)) failures.push(`docs/cli.md: the help line "${usage.line}" is not in a code block. Copy it there.`);
    for (const flag of usage.flags.keys()) {
        if (!prose.includes(`\`${flag}\``)) failures.push(`docs/cli.md: ${flag} (from "${usage.line}") has no description. Add it to a flag table as \`${flag}\`.`);
    }
}

function tokenize(command) {
    const tokens = [];
    for (const match of command.matchAll(/'[^']*'|"[^"]*"|\S+/g)) {
        const token = match[0];
        if (/^[|<>;&]/.test(token) || token === "2>&1") break;
        tokens.push(token.replace(/^(['"])(.*)\1$/, "$2"));
    }
    return tokens;
}

/** Why `command` does not fit the help, or null when it does. */
function problem(command) {
    const tokens = tokenize(command);
    if (tokens.length === 2 && ["help", "--help", "-h"].includes(tokens[1])) return null;
    const usage = grammar
        .filter((candidate) => candidate.words.length > 1 || candidate.flags.has(tokens[1]))
        .filter((candidate) => candidate.words.every((word, index) => tokens[index] === word))
        .sort((left, right) => right.words.length - left.words.length)[0];
    if (!usage) {
        // A group such as `nook db` names the commands under it.
        const group = grammar.some((candidate) => tokens.every((token, index) => candidate.words[index] === token));
        return group ? null : "no line of the help starts this way";
    }
    const rest = tokens.slice(usage.words.length);
    let positionals = 0;
    for (let index = 0; index < rest.length; index += 1) {
        const token = rest[index];
        if (token === "--") break;
        if (token.startsWith("-")) {
            const name = token.split("=")[0];
            if (GLOBAL_FLAGS.has(name)) continue;
            if (!usage.flags.has(name)) return `${name} is not an option of "${usage.line}"`;
            if (usage.flags.get(name) && !token.includes("=")) index += 1;
            continue;
        }
        positionals += 1;
    }
    if (positionals > usage.slots) return `it has more arguments than "${usage.line}" takes`;
    if (usage.words.join(" ") === "nook docs" && rest[0] && !rest[0].startsWith("<") && !existsSync(join(root, "docs", `${rest[0].replace(/\.md$/, "")}.md`))) {
        return `there is no page docs/${rest[0]}.md`;
    }
    return null;
}

let checked = 0;
for (const { path, text } of documentationFiles()) {
    for (const { number, line, fence } of lines(text)) {
        const commands = [];
        if (fence === "sh") {
            const command = line.replace(/^\$ /, "").replace(/^docker compose exec (?:-T )?nook (?=nook )/, "");
            if (command.startsWith("nook ")) commands.push(command);
        }
        else if (fence === null) {
            for (const span of line.matchAll(/`(nook [^`]+)`/g)) commands.push(span[1]);
        }
        for (const command of commands) {
            checked += 1;
            const why = problem(command);
            if (why) failures.push(`${path}:${number}: "${command}" does not parse: ${why}.`);
        }
    }
}
report(failures, `docs/cli.md covers all ${grammar.length} help lines and their flags, and all ${checked} nook commands in the docs parse.`);
