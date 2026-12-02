// Validates identity subjects (the auth `sub` value): non-empty, well-formed
// Unicode, and at most IDENTITY_SUBJECT_MAX_BYTES of UTF-8.
export const IDENTITY_SUBJECT_MAX_BYTES = 512;
const utf8Encoder = new TextEncoder();
export function isWellFormedUnicodeScalarString(value: string): boolean {
    for (let index = 0; index < value.length; index += 1) {
        const codeUnit = value.charCodeAt(index);
        if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
            const next = value.charCodeAt(index + 1);
            if (index + 1 >= value.length || next < 0xdc00 || next > 0xdfff) {
                return false;
            }
            index += 1;
        }
        else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
            return false;
        }
    }
    return true;
}
export function parseIdentitySubject(value: unknown): string | null {
    if (typeof value !== "string" ||
        value.trim().length === 0 ||
        !isWellFormedUnicodeScalarString(value) ||
        utf8Encoder.encode(value).byteLength > IDENTITY_SUBJECT_MAX_BYTES) {
        return null;
    }
    return value;
}
