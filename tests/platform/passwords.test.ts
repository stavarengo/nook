// Password hashing: what a stored hash records, and how many derivations run at once.
import assert from "node:assert/strict";
import { scryptSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { hashPassword, verifyPassword } from "../../dist/platform/passwords.js";

test("a flood of password checks leaves the thread pool free for file reads", async () => {
    const stored = await hashPassword("correct horse battery staple");
    const started = performance.now();
    assert.equal(await verifyPassword("not the password at all", stored), false);
    const oneCheck = performance.now() - started;
    const flood = Array.from({ length: 8 }, () => verifyPassword("not the password at all", stored));
    const readStarted = performance.now();
    await readFile(new URL(import.meta.url));
    const readMs = performance.now() - readStarted;
    await Promise.all(flood);
    assert.ok(readMs < oneCheck / 2, `a file read took ${Math.round(readMs)} ms behind password checks of ${Math.round(oneCheck)} ms each`);
});

test("a new hash records scrypt N=2^15, r=8, p=3, and a hash made at another cost still verifies with its own", async () => {
    const password = "correct horse battery staple";
    const stored = await hashPassword(password);
    assert.match(stored, /^scrypt\$32768\$8\$3\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/);
    assert.equal(await verifyPassword(password, stored), true);
    const salt = Buffer.from("a salt of sixteen");
    const older = ["scrypt", 32768, 8, 1, salt.toString("base64url"), scryptSync(password, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }).toString("base64url")].join("$");
    assert.equal(await verifyPassword(password, older), true);
    assert.equal(await verifyPassword("not the password at all", older), false);
});
