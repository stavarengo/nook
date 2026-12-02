import { stableStringify } from "./_core/index.js";
export function subscriptionIdFromWireArgs(name: string, args: unknown): string {
    const wireArgs = Array.isArray(args) ? args : [];
    return `${name}:${stableStringify(wireArgs) ?? "[]"}`;
}
