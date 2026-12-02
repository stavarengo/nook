// Error helpers shared by the host and the SDK.
/** The message of an Error, or the string form of any other thrown value. */
export function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
/** True when a filesystem error reports a missing path. */
export function isEnoent(error: unknown): boolean {
    return (error as { code?: unknown } | null | undefined)?.code === "ENOENT";
}
