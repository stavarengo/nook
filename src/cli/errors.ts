// Shared CLI error messages. Keep structured server reasons intact.
// Callers can add a known next step. Status hints cover responses without a
// structured reason.
import { cliCommand } from "../command.js";
import { shellQuote } from "./args.js";
function apiOption(api: string | undefined): string {
    return api ? ` --api ${shellQuote(api)}` : "";
}
/** The sign-in command for an API origin, with `--api` so it works where the server is not configured. */
export function signInCommand(api?: string): string {
    return `${cliCommand} auth login${apiOption(api)}`;
}
/**
 * "You are signed out" plus the two ways to fix it. Pass `what` to name the
 * operation that needed the credentials.
 */
export function notAuthenticatedMessage(api: string, what?: string): string {
    const lead = what
        ? `${what} needs an owner's credential for ${api}.`
        : `Not authenticated for ${api}.`;
    return `${lead} Run ${signInCommand(api)}, or set NOOK_TOKEN to a token from ${cliCommand} token create --personal --name ci${apiOption(api)}.`;
}
/** Bound error text and escape C0 and C1 controls before printing it. */
export function terminalSafeText(text: string): string {
    const capped = text.length > 400 ? `${text.slice(0, 400)}...` : text;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Escape terminal control characters.
    return capped.replace(/[\u0000-\u001f\u007f-\u009f]/g, (character) => character === "\n" || character === "\t" ? " " : `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
/** Reset time and next step from a rate-limit error body. */
function rateLimitDetails(body: Record<string, unknown>): string[] {
    const field = (name: string): string | null => {
        const value = body[name];
        return typeof value === "string" && value.trim() ? value.trim() : null;
    };
    if (!field("bucket")) {
        return [];
    }
    const resetAt = field("resetAt");
    const suggestion = field("suggestion");
    return [
        ...(resetAt ? [`Resets at ${resetAt}.`] : []),
        ...(suggestion ? [suggestion] : [])
    ];
}
/** Read a structured server reason, or keep unstructured text for context. */
function responseErrorDetails(body: string | undefined): { detail: string; hasStructuredReason: boolean } {
    const text = (body ?? "").trim();
    if (!text) {
        return { detail: "", hasStructuredReason: false };
    }
    try {
        const parsed: unknown = JSON.parse(text);
        if (parsed &&
            typeof parsed === "object" &&
            "error" in parsed &&
            typeof parsed.error === "string") {
            const detail = terminalSafeText([parsed.error.trim(), ...rateLimitDetails(parsed)].join(" ").trim());
            return { detail, hasStructuredReason: detail.length > 0 };
        }
    }
    catch {
        // Not JSON. Fall through and use the raw text.
    }
    return { detail: terminalSafeText(text), hasStructuredReason: false };
}
/**
 * What to do when the server refused (401) or did not allow (403) the credential the CLI sent.
 * NOOK_TOKEN wins over the saved sign-in, so while it is set, signing in again changes nothing.
 */
export function refusedCredentialAction(status: 401 | 403, api?: string): string {
    if (status === 403) {
        return process.env.NOOK_TOKEN
            ? "NOOK_TOKEN belongs to an account or an app that may not do this. Use a token of the owner, for this app or for the whole account."
            : `Sign in as an owner who may do this: run ${signInCommand(api)}.`;
    }
    return process.env.NOOK_TOKEN
        ? `The CLI sent NOOK_TOKEN, which it uses instead of any sign-in. Set NOOK_TOKEN to a working token from ${cliCommand} token create, or unset it to use ${signInCommand(api)}.`
        : `Run ${signInCommand(api)}.`;
}
/** The next action implied by a status code alone, when the server sent none. */
function nextActionForStatus(status: number, api: string | undefined): string {
    if (status === 401 || status === 403) {
        return refusedCredentialAction(status, api);
    }
    if (status === 404) {
        return `Check the id or URL in the command. List the apps you own with ${cliCommand} apps list${apiOption(api)}.`;
    }
    if (status === 429) {
        return "Check the request limit and its reset time before trying again.";
    }
    if (status === 408 || status >= 500) {
        return "The operation may already have completed. Check its current state before you run the command again.";
    }
    // Every failure has to end in something the caller can do, so no status
    // falls through without an action.
    return `Check the arguments with ${cliCommand} help, then run the command again.`;
}
/**
 * Message for a failed request to a server. `what` names the operation, the
 * server's error text is kept when it sent one. Explicit caller hints remain.
 * Status guidance is used only when there is no non-empty structured reason,
 * so transport failures keep conservative advice without guessing at server recovery.
 * A 401 always gets it: only the client knows which credential it sent.
 */
export function requestFailedMessage({ api, body, next, status, what }: {
    api?: string;
    body?: string;
    next?: string;
    status: number;
    what: string;
}): string {
    const { detail, hasStructuredReason } = responseErrorDetails(body);
    const label = terminalSafeText(what);
    const head = detail
        ? `${label} failed with HTTP ${status}: ${detail}`
        : `${label} failed with HTTP ${status}.`;
    // Only the client knows which API the recovery commands must target.
    const action = next ?? (hasStructuredReason && status !== 401 ? "" : nextActionForStatus(status, api));
    const message = action ? `${head} ${terminalSafeText(action)}` : head;
    return api
        ? `${message} ${terminalSafeText(`Use${apiOption(api)} for commands on this host.`)}`
        : message;
}
