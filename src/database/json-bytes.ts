// UTF-8 size of a row as the store keeps it, used for state byte accounting.
export function jsonByteLength(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value ?? null), "utf8");
}
