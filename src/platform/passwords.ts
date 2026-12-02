import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";

export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_BYTES = 1024;

// OWASP's scrypt setting with the least memory per derivation (32 MiB). Each hash records its own, so this can change later.
const COST = { N: 2 ** 15, r: 8, p: 3 };
const KEY_BYTES = 32;
// Each derivation holds one of libuv's four threads and its memory until it ends. Past this many at once, checks wait their turn, so a flood of sign-ins leaves threads for file and database work.
const MAX_DERIVATIONS = 2;
let derivations = 0;
const waiting: (() => void)[] = [];

async function derive(password: string, salt: Buffer, options: ScryptOptions): Promise<Buffer> {
    if (derivations < MAX_DERIVATIONS) {
        derivations += 1;
    }
    else {
        await new Promise<void>((resolve) => waiting.push(resolve));
    }
    try {
        return await new Promise((resolve, reject) => {
            scrypt(password.normalize("NFKC"), salt, KEY_BYTES, { ...options, maxmem: 256 * options.N! * options.r! }, (error, key) => error ? reject(error) : resolve(key));
        });
    }
    finally {
        // A waiting check takes over the slot, so the count stays the same.
        const next = waiting.shift();
        if (next) {
            next();
        }
        else {
            derivations -= 1;
        }
    }
}

/** Says what is wrong with a new password ("is shorter than ..."), or returns null when it is acceptable. */
export function passwordProblem(password: string): string | null {
    if ([...password].length < MIN_PASSWORD_LENGTH) {
        return `is shorter than ${MIN_PASSWORD_LENGTH} characters.`;
    }
    if (Buffer.byteLength(password) > MAX_PASSWORD_BYTES) {
        return `is longer than ${MAX_PASSWORD_BYTES} bytes.`;
    }
    return null;
}

/** Returns `scrypt$<N>$<r>$<p>$<salt>$<key>`, parameters included so they can change later. */
export async function hashPassword(password: string): Promise<string> {
    const salt = randomBytes(16);
    const key = await derive(password, salt, COST);
    return ["scrypt", COST.N, COST.r, COST.p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

/**
 * Checks a password against a stored hash. With no usable hash (unknown login, account without a password)
 * it still spends the time of one derivation, so the answer's timing does not reveal which logins exist.
 */
export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
    const parts = stored?.split("$") ?? [];
    const [N, r, p] = parts.slice(1, 4).map(Number);
    const sane = Number.isInteger(Math.log2(N)) && N >= 2 ** 14 && N <= 2 ** 20 && r >= 1 && r <= 32 && p >= 1 && p <= 4;
    if (parts.length !== 6 || parts[0] !== "scrypt" || !sane || Buffer.byteLength(password) > MAX_PASSWORD_BYTES) {
        await derive(password.slice(0, MAX_PASSWORD_BYTES), randomBytes(16), COST);
        return false;
    }
    const expected = Buffer.from(parts[5], "base64url");
    const actual = await derive(password, Buffer.from(parts[4], "base64url"), { N, r, p });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
}
