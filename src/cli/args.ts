import { isAbsolute, resolve } from "node:path";
import { cliCommand } from "../command.js";
export const root: string = process.cwd();
export function usage(): void {
    console.log(`nook

Usage:
  ${cliCommand} --version
  ${cliCommand} new [name] [--template todo] [--no-git]
  ${cliCommand} create [name] [--template todo] [--no-git]
  ${cliCommand} init [--template todo] [--no-git]   # create the app in the current directory
  ${cliCommand} dev [app-dir] [--port 3000] [--host 127.0.0.1]
  ${cliCommand} build [app-dir] [--out .nook/artifacts/app.json] [--json]
  ${cliCommand} deploy [app-dir] [--api <url>] [--delete-table TABLE=COUNT] [--json]
  ${cliCommand} apps list [--api <url>] [--json]
  ${cliCommand} apps archive <app-id> [--api <url>] [--json]
  ${cliCommand} apps restore <app-id> [--api <url>] [--json]
  ${cliCommand} apps terminate <app-id> --yes [--api <url>] [--json]
  ${cliCommand} auth login [--api <url>] [--json]
  ${cliCommand} auth status [--api <url>] [--json]
  ${cliCommand} auth logout [--api <url>]
  ${cliCommand} token create --name <name> [--personal] [--api <url>] [--json]
  ${cliCommand} token list [--api <url>] [--json]
  ${cliCommand} token revoke <token-id> [--api <url>]
  ${cliCommand} domains add <hostname> [--api <url>] [--json]
  ${cliCommand} domains list [--api <url>] [--json]
  ${cliCommand} domains remove <hostname> [--api <url>] [--json]
  ${cliCommand} inspect [app-id-or-url] [--port 3000] [--api <url>] [--usage] [--json]
  ${cliCommand} run-many [app-dir] [--count 20] [--base-port 4000]
  ${cliCommand} auth as <name>
  ${cliCommand} auth reset
  ${cliCommand} db list [app-id-or-url] [--port 3000]
  ${cliCommand} db dump [app-id-or-url] [--port 3000]
  ${cliCommand} db export [app-id-or-url] [--port 3000] [--out <file>]
  ${cliCommand} logs [app-id-or-url] [--port 3000]
  ${cliCommand} storage list [app-id-or-url] [--prefix <key-prefix>] [--port 3000] [--json]
  ${cliCommand} storage get <key> [app-id-or-url] [--out <file>] [--port 3000] [--json]
  ${cliCommand} storage put <file> [app-id-or-url] [--public] [--content-type <type>] [--port 3000] [--json]
  ${cliCommand} storage delete <key> [app-id-or-url] [--port 3000] [--json]
  ${cliCommand} docs [page]   # print a documentation page; with no page, list them
  ${cliCommand} check-proxy [--api <url>] [--json]   # check that your proxy passes the server's security headers through

On the server, inside its container:
  ${cliCommand} serve   # run the server; ${cliCommand} serve --help lists its settings
  ${cliCommand} admin <command>   # accounts and tokens; ${cliCommand} admin --help lists the commands
`);
}
export function usageError(message: string): never {
    usage();
    throw new Error(message);
}
export function readArg(args: string[], name: string, fallback: string): string;
export function readArg(args: string[], name: string, fallback?: string): string | undefined;
export function readArg(args: string[], name: string, fallback?: string): string | undefined {
    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index];
        if (arg === "--") {
            break;
        }
        if (arg === name) {
            const value = args[index + 1];
            if (!value || value.startsWith("-")) {
                throw new Error(`${name} needs a value. Write it as ${name} <value> or ${name}=<value>.`);
            }
            return value;
        }
        if (arg.startsWith(`${name}=`)) {
            const value = arg.slice(name.length + 1);
            if (!value) {
                throw new Error(`${name} needs a value. Write it as ${name} <value> or ${name}=<value>.`);
            }
            return value;
        }
    }
    return fallback;
}
export const optionsWithValues: Set<string> = new Set([
    "--api",
    "--base-port",
    "--content-type",
    "--count",
    "--delete-table",
    "--host",
    "--key",
    "--name",
    "--out",
    "--port",
    "--prefix",
    "--template"
]);
export function positionals(args: string[]): string[] {
    const values: string[] = [];
    for (let index = 0; index < args.length; index += 1) {
        const value = args[index];
        if (value === "--") {
            values.push(...args.slice(index + 1));
            break;
        }
        if (value.startsWith("--")) {
            if (optionsWithValues.has(value) && args[index + 1] && !args[index + 1].startsWith("-")) {
                index += 1;
            }
            continue;
        }
        values.push(value);
    }
    return values;
}
export function readNumberArg(args: string[], name: string, fallback: number, { allowZero = false }: {
    allowZero?: boolean;
} = {}): number {
    const raw = readArg(args, name, String(fallback));
    const value = Number(raw);
    // Only a server command can use zero to ask the OS for a free port.
    const minimum = allowZero ? 0 : 1;
    if (!raw.trim() || !Number.isInteger(value) || value < minimum || (name === "--port" && value > 65535)) {
        throw new Error(name === "--port"
            ? `${name} got ${JSON.stringify(raw)}. Pass a whole number from ${minimum} through 65535, for example ${name} ${fallback}.${allowZero ? " Use 0 to let the OS pick a free port." : ""}`
            : `${name} got ${JSON.stringify(raw)}. Pass a positive whole number, for example ${name} ${fallback}.`);
    }
    return value;
}
export function hasFlag(args: string[], name: string): boolean {
    for (const arg of args) {
        if (arg === "--") {
            break;
        }
        if (arg === name) {
            return true;
        }
    }
    return false;
}
export function resolveAppDir(value?: string): string {
    if (!value) {
        return root;
    }
    return isAbsolute(value) ? value : resolve(root, value);
}
/** Rows as aligned columns, the first row being the header. */
export function table(rows: string[][]): string {
    const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
    return rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column])).join("  ").trimEnd()).join("\n");
}
export function shellQuote(value: string): string {
    const text = String(value);
    if (/^[A-Za-z0-9_./:=,@%+-]+$/.test(text)) {
        return text;
    }
    return `'${text.replaceAll("'", "'\\''")}'`;
}

export type ParsedOptions = { values: Map<string, string>; flags: Set<string>; positionals: string[] };

export function parseOptions(args: string[], valueOptions: string[], flagOptions: string[], help: string, unique = false): ParsedOptions {
    const parsed: ParsedOptions = { values: new Map(), flags: new Set(), positionals: [] };
    const takesValue = new Set(valueOptions);
    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index];
        if (unique && arg === "--") {
            parsed.positionals.push(...args.slice(index + 1));
            break;
        }
        if (!arg.startsWith("--")) {
            parsed.positionals.push(arg);
            continue;
        }
        const [name, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
        if (unique && (parsed.values.has(name) || parsed.flags.has(name))) {
            throw new Error(`Pass ${name} only once.`);
        }
        if (takesValue.has(name)) {
            const value = inline ?? args[(index += 1)];
            if (!value || (inline === undefined && value.startsWith("--"))) {
                throw new Error(`${name} needs a value. Write it as ${name} <value> or ${name}=<value>.`);
            }
            parsed.values.set(name, value);
        }
        else if (flagOptions.includes(name) && inline === undefined) {
            parsed.flags.add(name);
        }
        else {
            throw new Error(`Unknown option ${name}. Run ${help} to list the options.`);
        }
    }
    return parsed;
}
