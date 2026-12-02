#!/usr/bin/env node
import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DiagnosticsError } from "./artifact/index.js";
import { NOOK_VERSION } from "./version.js";
import { cliCommand } from "./command.js";
import { hasFlag, positionals, readArg, usage, usageError } from "./cli/args.js";
import { appCommands, appsCommand } from "./cli/apps.js";
import { authCommand } from "./cli/auth-store.js";
import { serverAuthCommand, tokenCommand } from "./cli/auth-command.js";
import { buildApp } from "./cli/build.js";
import { checkProxyCommand } from "./cli/check-proxy.js";
import { buildCommand, deployCommand } from "./cli/deploy.js";
import { domainsCommand } from "./cli/domains.js";
import { dev, startDevServer } from "./cli/dev.js";
import { docsCommand } from "./cli/docs.js";
import { dbCommand, inspectCommand, logsCommand } from "./cli/inspect.js";
import { initCommand, newCommand, runMany } from "./cli/scaffold.js";
import { storageCommand } from "./cli/storage.js";
import { adminCommand } from "./platform/admin.js";
import { serveCommand } from "./platform/serve.js";
export { buildApp, startDevServer };
const deployFlags = new Set(["--json"]);
function validateDeployArguments(args: string[]): void {
    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index];
        if (arg === "--") {
            break;
        }
        if (!arg.startsWith("-")) {
            continue;
        }
        if (arg === "--api" || arg === "--delete-table") {
            readArg(args.slice(index), arg);
            index += 1;
            continue;
        }
        if (arg.startsWith("--api=") || arg.startsWith("--delete-table=")) {
            readArg([arg], arg.slice(0, arg.indexOf("=")));
            continue;
        }
        if (!deployFlags.has(arg)) {
            usageError(`Unknown deploy option: ${arg}. ${cliCommand} deploy takes --json, --api <url>, and --delete-table TABLE=COUNT.`);
        }
    }
}
const commands = new Map([
    ["new", newCommand],
    ["create", newCommand],
    ["init", initCommand],
    ["dev", dev],
    ["build", buildCommand],
    [
        "deploy",
        async (args) => {
            const end = args.indexOf("--");
            const [dir] = positionals(end === -1 ? args : args.slice(0, end));
            if (appCommands.has(dir)) {
                usageError(`Unknown command: deploy ${dir}. Use ${cliCommand} apps ${dir}, or pass ./${dir} to deploy that directory.`);
            }
            if (dir && /^[a-z][a-z-]*$/.test(dir) && !existsSync(dir)) {
                usageError(`Unknown command: deploy ${dir}. To deploy a directory, pass its path. Run ${cliCommand} help to print every command.`);
            }
            validateDeployArguments(args);
            await deployCommand(args);
        }
    ],
    ["apps", appsCommand],
    ["domains", domainsCommand],
    ["inspect", inspectCommand],
    ["run-many", runMany],
    [
        "auth",
        async (args) => {
            if (!(await serverAuthCommand(args))) {
                await authCommand(args);
            }
        }
    ],
    ["token", tokenCommand],
    ["db", dbCommand],
    ["logs", logsCommand],
    ["storage", storageCommand],
    ["docs", docsCommand],
    ["check-proxy", checkProxyCommand]
]);
// Server-side commands, run inside the server's container. Each prints its own help.
const serverCommands = new Map([
    ["serve", serveCommand],
    ["admin", adminCommand]
]);
export async function runCli(argv: string[] = process.argv.slice(2)): Promise<void> {
    const [command, ...args] = argv;
    if (!command || command === "help" || command === "--help" || command === "-h") {
        usage();
        return;
    }
    if (command === "--version" && args.length === 0) {
        console.log(NOOK_VERSION);
        return;
    }
    const serverCommand = serverCommands.get(command);
    if (serverCommand) {
        await serverCommand(args);
        return;
    }
    const runCommand = commands.get(command);
    if (!runCommand) {
        usageError(`Unknown command: ${command}. Run ${cliCommand} help to print every command.`);
    }
    if (hasFlag(args, "--help") || hasFlag(args, "-h")) {
        usage();
        return;
    }
    await runCommand(args);
}
function isMainModule() {
    try {
        return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
    }
    catch {
        return false;
    }
}
export function reportCliError(error: unknown): void {
    if (error instanceof DiagnosticsError) {
        console.error(`Build failed. Fix ${error.diagnostics.length === 1 ? "this" : "each"} problem, then run the command again:`);
        for (const diagnostic of error.diagnostics) {
            console.error(`- ${diagnostic.file}: ${diagnostic.message}`);
        }
        process.exitCode = 1;
        return;
    }
    // Agents read stderr, and a stack trace buries the one line that says what to
    // do. Print the message. NOOK_DEBUG=1 brings the stack back for maintainers.
    if (error instanceof Error && error.message && !process.env.NOOK_DEBUG) {
        console.error(error.message);
    }
    else {
        console.error(error);
    }
    process.exitCode = 1;
}
if (isMainModule()) {
    runCli().catch(reportCliError);
}
