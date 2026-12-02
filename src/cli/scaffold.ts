import { execFile } from "node:child_process";
import { existsSync, lstatSync, statSync, type Dirent } from "node:fs";
import { mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { errorMessage } from "../_core/index.js";
import { cliCommand } from "../command.js";
import { generateDefaultFaviconSvg } from "../favicon.js";
import { hasFlag, positionals, readArg, readNumberArg, resolveAppDir, root, shellQuote } from "./args.js";
import { startDevServer } from "./dev.js";
const execFileAsync = promisify(execFile);
const todoTemplateRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../templates/todo");
const todoTemplateFiles: [string, string][] = ([
    ["gitignore", ".gitignore"],
    "AGENTS.md",
    "README.md",
    "client/index.tsx",
    "server/index.ts",
    "shared/todo.ts"
] satisfies ([string, string] | string)[]).map((file): [string, string] => Array.isArray(file) ? file : [file, file]);
function renderTemplate(source: string, title: string): string {
    return source
        .replaceAll("{{APP_TITLE}}", () => title)
        .replaceAll("{{APP_TITLE_JSON}}", () => JSON.stringify(title))
        .replaceAll("{{NOOK_CLI_COMMAND}}", () => cliCommand);
}
async function readTodoTemplate(path: string, title: string): Promise<string> {
    return renderTemplate(await readFile(join(todoTemplateRoot, path), "utf8"), title);
}
async function todoTemplate(title: string): Promise<Record<string, string>> {
    const files: Record<string, string> = Object.fromEntries(await Promise.all(todoTemplateFiles.map(async ([sourcePath, outputPath]) => [outputPath, await readTodoTemplate(sourcePath, title)])));
    files["favicon.svg"] = generateDefaultFaviconSvg({ title });
    files["CLAUDE.md"] = "@AGENTS.md\n";
    return files;
}
/** `nook new [name]`: create an app in a new or empty directory. Prompts for a name in a terminal. */
export async function newCommand(args: string[]): Promise<void> {
    const [nameArg] = positionals(args);
    const name = nameArg ?? (await promptForAppName());
    if (!name) {
        throw new Error(`App name is empty. Run ${cliCommand} new my-app to name the directory to create, or run ${cliCommand} init to use the current directory.`);
    }
    await createApp(name, args);
}
/** `nook init`: create an app in the current directory. Never prompts. A directory argument works like `new <dir>`. */
export async function initCommand(args: string[]): Promise<void> {
    const [dirArg] = positionals(args);
    await createApp(dirArg ?? ".", args);
}
// A directory with only these entries counts as empty: hidden files and folders
// (.git, .gitignore, .vscode, ...), and README, LICENSE, AGENTS.md, and CLAUDE.md
// files. That covers a fresh `git init`, a new GitHub repo, and agent tool config.
function isStarterEntry(entry: Dirent): boolean {
    const { name } = entry;
    if (name.startsWith(".")) {
        return true;
    }
    return !entry.isDirectory() && (isReadme(name) || /^licen[cs]e(\.|$)/i.test(name) || name === "AGENTS.md" || name === "CLAUDE.md");
}
/** True when dir has a server entry that imports nook/server. Another project's server/index.ts does not count. */
async function isNookApp(dir: string): Promise<boolean> {
    for (const entry of ["server/index.ts", "server/index.js"]) {
        const source = await readFile(join(dir, entry), "utf8").catch(() => "");
        if (/\bfrom\s*["']nook\/server["']/.test(source)) {
            return true;
        }
    }
    return false;
}
function isReadme(name: string): boolean {
    return /^readme(\.|$)/i.test(name);
}
/**
 * Writes the starter app into dirArg. The directory can be missing, empty,
 * or hold only starter entries. Existing .gitignore, AGENTS.md, and CLAUDE.md
 * files get the Nook lines added at the end, and an existing README is kept.
 * Any other file stops the command before it writes anything, because the whole
 * directory becomes the app.
 */
async function createApp(dirArg: string, args: string[]): Promise<void> {
    const template = readArg(args, "--template", "todo");
    if (template !== "todo") {
        throw new Error(`--template got ${JSON.stringify(template)}. Pass --template todo, the only template today.`);
    }
    const shouldInitGit = !hasFlag(args, "--no-git");
    const targetDir = resolveAppDir(dirArg);
    const cdArg = targetDir === root ? undefined : dirArg;
    if (await isNookApp(targetDir)) {
        console.log(`${targetDir} is already a Nook app. Nothing was written.`);
        printNextSteps(cdArg);
        return;
    }
    if (existsSync(targetDir) && !statSync(targetDir).isDirectory()) {
        throw new Error(`${targetDir} is a file. Pick a directory name that does not exist yet, for example ${cliCommand} new my-app.`);
    }
    const entries = existsSync(targetDir) ? await readdir(targetDir, { withFileTypes: true }) : [];
    const otherEntries = entries
        .filter((entry) => !isStarterEntry(entry))
        .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
        .sort();
    if (otherEntries.length > 0) {
        const shown = otherEntries.slice(0, 8).join(", ");
        const more = otherEntries.length > 8 ? `, and ${otherEntries.length - 8} more` : "";
        throw new Error(`${targetDir} already has project files: ${shown}${more}. Nothing was written.
Nook treats the whole directory as one app, so it only creates an app where there are no other project files. Hidden files, README, LICENSE, AGENTS.md, and CLAUDE.md are fine.
To keep this project and put the Nook app in a new subdirectory, run this command. Replace my-app with a name for the app:
  ${cliCommand} new my-app`);
    }
    const existingReadme = entries.find((entry) => isReadme(entry.name))?.name;
    const files = await todoTemplate(basename(targetDir));
    const wrote: string[] = [];
    const updated: string[] = [];
    const skipped: string[] = [];
    const listedPaths = new Set<string>();
    // Read every existing file before writing any, so a read error leaves the directory as it was.
    const writes: [string, string][] = [];
    // Links such as CLAUDE.md -> AGENTS.md resolve to one real file. Merge each real
    // file once, and never write through a link that leaves the directory.
    const realTargetDir = existsSync(targetDir) ? await realpath(targetDir) : targetDir;
    const mergedRealPaths = new Map<string, string>();
    for (const [path, contents] of Object.entries(files)) {
        const absolutePath = join(targetDir, path);
        if (path === "README.md" && existingReadme) {
            writes.push([join(targetDir, "NOOK-STARTER.md"), contents]);
            wrote.push("NOOK-STARTER.md");
            continue;
        }
        if (!lstatSync(absolutePath, { throwIfNoEntry: false })) {
            writes.push([absolutePath, contents]);
            wrote.push(path);
            continue;
        }
        const realPath = await realpath(absolutePath).catch(() => undefined);
        const relativeRealPath = realPath && relative(realTargetDir, realPath);
        if (!realPath || !relativeRealPath || relativeRealPath.startsWith("..") || isAbsolute(relativeRealPath)) {
            skipped.push(`${path} (links outside this directory)`);
            listedPaths.add(path);
            continue;
        }
        const firstPath = mergedRealPaths.get(realPath);
        if (firstPath) {
            skipped.push(`${path} (same file as ${firstPath})`);
            listedPaths.add(path);
            continue;
        }
        mergedRealPaths.set(realPath, path);
        if (!statSync(realPath).isFile()) {
            throw new Error(`${absolutePath} is not a regular file. Move it out of the way, then run the command again.`);
        }
        const merge = mergeIntoExistingFile(path, await readFile(realPath, "utf8"), contents);
        if (merge) {
            writes.push([realPath, merge.contents]);
            updated.push(`${path} (${merge.change})`);
            listedPaths.add(path);
        }
    }
    for (const [absolutePath, contents] of writes) {
        await mkdir(dirname(absolutePath), { recursive: true });
        await writeFile(absolutePath, contents);
    }
    // Hidden entries like .git are left out to keep the list short.
    const kept = entries.map((entry) => entry.name).filter((name) => !name.startsWith(".") && !listedPaths.has(name)).sort();
    console.log(`Created Nook app at ${targetDir}`);
    for (const [label, paths] of [["Wrote", wrote], ["Updated", updated], ["Kept", kept], ["Skipped", skipped]] as const) {
        if (paths.length > 0) {
            console.log(`  ${label}: ${paths.join(", ")}`);
        }
    }
    if (shouldInitGit) {
        // Stage only what Nook wrote or updated. Other files, such as a .env, stay out of the commit.
        const realDir = await realpath(targetDir);
        const writtenPaths = await Promise.all(writes.map(async ([absolutePath]) => relative(realDir, await realpath(absolutePath))));
        console.log(await initializeGitRepository(targetDir, writtenPaths, entries.length > 0));
    }
    else {
        console.log("Skipped git setup (--no-git).");
    }
    console.log(`
Project files:
  AGENTS.md contains the Nook-specific instructions for agents working in this app.
  CLAUDE.md imports AGENTS.md for Claude-based workflows.`);
    printNextSteps(cdArg);
}
/**
 * Adds the Nook lines to a .gitignore, AGENTS.md, or CLAUDE.md that already
 * exists. Returns undefined when the file already has them or is not one of those.
 */
function mergeIntoExistingFile(path: string, existing: string, template: string): {
    contents: string;
    change: string;
} | undefined {
    const append = (block: string): string => (existing.trim() ? `${existing.trimEnd()}\n\n${block}` : block);
    if (path === ".gitignore") {
        const present = new Set(existing.split(/\r?\n/).map((line) => line.trim()));
        const missing = template.split("\n").filter((line) => line.trim() && !present.has(line.trim()));
        return missing.length > 0 ? { contents: append(`${missing.join("\n")}\n`), change: `added ${missing.join(", ")}` } : undefined;
    }
    if (path === "AGENTS.md" && !existing.includes("# Nook app instructions")) {
        return { contents: append(template), change: "added the Nook instructions at the end" };
    }
    if (path === "CLAUDE.md" && !existing.includes("@AGENTS.md")) {
        return { contents: append("@AGENTS.md\n"), change: "added @AGENTS.md" };
    }
    return undefined;
}
function printNextSteps(cdArg: string | undefined): void {
    console.log(`
Next:${cdArg ? `\n  cd ${shellQuote(cdArg)}` : ""}
  ${cliCommand} dev

Deploy:
  ${cliCommand} deploy

Notice to agents who run this command:
  make sure to read AGENTS.md before changing files in this app.`);
}
async function initializeGitRepository(targetDir: string, writtenPaths: string[], hadFiles: boolean): Promise<string> {
    if (await isInsideGitWorkTree(targetDir)) {
        return "Git: using the existing repository. The new files are not committed.";
    }
    try {
        await execFileAsync("git", ["init"], { cwd: targetDir });
        await execFileAsync("git", ["add", "--", ...writtenPaths], { cwd: targetDir });
        await execFileAsync("git", ["-c", "user.name=Nook", "-c", "user.email=nook@example.invalid", "commit", "-m", "Initial Nook app"], { cwd: targetDir });
        return `Initialized git repository and created initial commit.${hadFiles ? " Only the files Nook wrote or updated are committed." : ""}`;
    }
    catch (error) {
        return `Skipped git setup: ${errorMessage(error)}`;
    }
}
async function isInsideGitWorkTree(cwd: string): Promise<boolean> {
    try {
        const { stdout } = await execFileAsync("git", ["rev-parse", "--is-inside-work-tree"], { cwd });
        return stdout.trim() === "true";
    }
    catch {
        return false;
    }
}
async function promptForAppName(): Promise<string> {
    if (!process.stdin.isTTY) {
        throw new Error(`App name is required in a non-interactive shell. Run ${cliCommand} new my-app, or run ${cliCommand} init to use the current directory.`);
    }
    const rl = createInterface({
        input: process.stdin,
        output: process.stdout
    });
    try {
        return (await rl.question("App name: ")).trim();
    }
    finally {
        rl.close();
    }
}
export async function runMany(args: string[]): Promise<void> {
    const [appArg] = positionals(args);
    const appDir = resolveAppDir(appArg);
    const count = readNumberArg(args, "--count", 20);
    const basePort = readNumberArg(args, "--base-port", 4000);
    if (basePort < 1 || basePort > 65535) {
        throw new Error(`--base-port ${basePort} is outside the TCP port range. Pick a base port from 1 through 65535.`);
    }
    if (basePort + count - 1 > 65535) {
        throw new Error(`--base-port ${basePort} plus --count ${count} runs past port 65535, the top of the TCP port range. Use --count ${65535 - basePort + 1} or less, or pick a lower --base-port.`);
    }
    const handles: Awaited<ReturnType<typeof startDevServer>>[] = [];
    try {
        for (let index = 0; index < count; index += 1) {
            handles.push(await startDevServer({
                appDir,
                port: basePort + index,
                appId: `run-many-${basePort + index}`,
                quiet: true
            }));
        }
    }
    catch (error) {
        await Promise.allSettled(handles.map((handle) => handle.close()));
        throw error;
    }
    console.log(`Started ${handles.length} Nook apps:`);
    for (const handle of handles) {
        console.log(handle.url);
    }
    async function stop(): Promise<void> {
        await Promise.allSettled(handles.map((handle) => handle.close()));
    }
    process.once("SIGINT", async () => {
        await stop();
        process.exit(0);
    });
    process.once("SIGTERM", async () => {
        await stop();
        process.exit(0);
    });
    await new Promise(() => { });
}
