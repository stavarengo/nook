import type { CausalExecutionOutcome, CausalExecutionOwner } from "../_core/causal-execution.js";
export class AuthRevisionExhaustedError extends Error {
    constructor() {
        super("Authentication changed repeatedly during query execution.");
        this.name = "AuthRevisionExhaustedError";
    }
}
export type AuthChangeBudget = {
    attempts: number;
};
export async function executeWithCurrentAuthRevision<Auth, Result>(args: {
    beforeSnapshot?(): void;
    commit?(result: Result, revision: number): void;
    execute(auth: Auth): Promise<Result>;
    isCurrent?(): boolean;
    maxAttempts?: number;
    authChangeBudget?: AuthChangeBudget;
    onError?(error: unknown, revision: number): void;
    snapshot(): {
        auth: Auth;
        revision: number;
    };
}): Promise<{
    result: Result;
    revision: number;
}> {
    const maxAttempts = args.maxAttempts ?? 3;
    const budget = args.authChangeBudget ?? { attempts: 0 };
    while (budget.attempts < maxAttempts) {
        args.beforeSnapshot?.();
        const snapshot = args.snapshot();
        try {
            const result = await args.execute(snapshot.auth);
            if (args.snapshot().revision === snapshot.revision) {
                if (args.isCurrent && !args.isCurrent()) {
                    return { result, revision: snapshot.revision };
                }
                budget.attempts = 0;
                args.commit?.(result, snapshot.revision);
                return { result, revision: snapshot.revision };
            }
        }
        catch (error) {
            if (args.snapshot().revision === snapshot.revision) {
                if (args.isCurrent && !args.isCurrent()) {
                    throw error;
                }
                budget.attempts = 0;
                args.onError?.(error, snapshot.revision);
                throw error;
            }
        }
        budget.attempts += 1;
    }
    const terminalError = new AuthRevisionExhaustedError();
    const terminalRevision = args.snapshot().revision;
    if (args.isCurrent && !args.isCurrent()) {
        throw terminalError;
    }
    args.onError?.(terminalError, terminalRevision);
    throw terminalError;
}
type OwnedFailureOutcome = CausalExecutionOutcome<AuthRevisionOwnedOutcome>;
const reportedOwnedFailures = new WeakMap<CurrentAuthRevisionOwner, WeakSet<OwnedFailureOutcome>>();
function takeOwnedFailureReporting(owner: CurrentAuthRevisionOwner, outcome: OwnedFailureOutcome): boolean {
    let reported = reportedOwnedFailures.get(owner);
    if (!reported) {
        reported = new WeakSet<OwnedFailureOutcome>();
        reportedOwnedFailures.set(owner, reported);
    }
    if (reported.has(outcome)) {
        return false;
    }
    reported.add(outcome);
    return true;
}
type AuthRevisionOwnedOutcome = "executed" | "skipped" | {
    error: unknown;
    status: "reported-error";
};
export type CurrentAuthRevisionOwner = CausalExecutionOwner<AuthRevisionOwnedOutcome>;
export function emitLocalQueryTerminalError(args: {
    error: unknown;
    isCurrent(): boolean;
    name: string;
    remove(): void;
    requestId?: unknown;
    send(message: Record<string, unknown>): void;
    subscriptionId: string;
}): void {
    if (!args.isCurrent()) {
        return;
    }
    args.remove();
    const error = args.error instanceof Error ? args.error.message : String(args.error);
    args.send({ error, name: args.name, op: "query.error", subscriptionId: args.subscriptionId });
    if (args.requestId !== undefined) {
        args.send({ error, id: args.requestId, ok: false, op: "error" });
    }
}
export async function executeOwnedWithCurrentAuthRevision<Auth, Result>(args: {
    commit?(result: Result, revision: number): void;
    execute(auth: Auth): Promise<Result>;
    maxAttempts?: number;
    authChangeBudget?: AuthChangeBudget;
    ensureCurrentAuthRevision?: boolean;
    invalidationGeneration?: number;
    onError?(error: unknown, revision: number): void;
    owner: CurrentAuthRevisionOwner;
    preserveReservedRunner?: boolean;
    snapshot(): {
        auth: Auth;
        revision: number;
    };
}): Promise<"executed" | "skipped"> {
    if (args.ensureCurrentAuthRevision &&
        !args.owner.dirty &&
        args.owner.lastDeliveredAuthRevision === args.snapshot().revision) {
        return "skipped";
    }
    const outcome = await args.owner.request(async (context) => {
        if (args.ensureCurrentAuthRevision &&
            args.owner.lastDeliveredAuthRevision === args.snapshot().revision) {
            return "skipped";
        }
        try {
            await executeWithCurrentAuthRevision({
                beforeSnapshot: context.capture,
                authChangeBudget: args.authChangeBudget,
                commit: (result, revision) => {
                    args.owner.lastDeliveredAuthRevision = revision;
                    args.commit?.(result, revision);
                },
                execute: args.execute,
                isCurrent: context.isCurrent,
                maxAttempts: args.maxAttempts,
                onError: args.onError,
                snapshot: args.snapshot
            });
            return "executed";
        }
        catch (error) {
            return { error, status: "reported-error" };
        }
    }, {
        invalidationGeneration: args.invalidationGeneration,
        preserveReservedRunner: args.preserveReservedRunner
    });
    if (outcome.status === "failed") {
        if (args.onError && takeOwnedFailureReporting(args.owner, outcome)) {
            args.onError(outcome.error, args.snapshot().revision);
        }
        return "executed";
    }
    return outcome.status === "completed" && typeof outcome.result === "string"
        ? outcome.result
        : "executed";
}
