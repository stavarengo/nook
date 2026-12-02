// A shared failure shape for CLI commands that print either text or `--json`.
// Agents read stderr and exit codes, so every failure names what went wrong and
// what to run next instead of leaving a bare status code behind.
import { hasFlag } from "./args.js";
/** A command failure with a cause line and, when there is one, a next step. */
export class CommandFailure extends Error {
    readonly hint?: string;
    constructor(message: string, hint?: string) {
        super(message);
        this.name = "CommandFailure";
        this.hint = hint;
    }
}
/**
 * Print a failure and set exit code 1. With `--json` the failure is one JSON
 * object on stdout so a caller can parse success and failure the same way.
 */
export function reportCommandFailure(args: string[], failure: CommandFailure): void {
    if (hasFlag(args, "--json")) {
        console.log(JSON.stringify({ error: failure.message, ...(failure.hint ? { hint: failure.hint } : {}) }, null, 2));
    }
    else {
        console.error(failure.message);
        if (failure.hint) {
            console.error(failure.hint);
        }
    }
    process.exitCode = 1;
}
/** Run a command body, turning any `CommandFailure` into printed output plus exit code 1. */
export async function runCommandWithFailures(args: string[], body: () => Promise<void>): Promise<void> {
    try {
        await body();
    }
    catch (error) {
        if (!(error instanceof CommandFailure)) {
            throw error;
        }
        reportCommandFailure(args, error);
    }
}
