import assert from "node:assert/strict";
import { test } from "node:test";
import {
    IDENTITY_SUBJECT_MAX_BYTES, STABLE_USER_SUBJECT_PATTERN, accountIdentityId, createGuestAuth, createSignedOutAuth,
    decodeBase64UrlJson, decodeIdentityClaims, isGuestAuth, isSignedInAuth, isWellFormedUnicodeScalarString, parseIdentityProvider, parseIdentitySubject,
    requireSignedIn, stableSubjectFromClaims, toDisplayName, toGuestName, type IdentityClaims, type SignedInAuth
} from "../../dist/_core/index.js";

// Claims as a verifier could hand them over, including wrongly typed fields.
const claims = (value: Record<string, unknown>) => value as IdentityClaims;

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const token = (claims: unknown) => `${encode({ alg: "ES256" })}.${encode(claims)}.signature-not-checked`;
const STABLE = "usr_abcdefghijklmnop";

test("identity constants", () => {
    assert.equal(IDENTITY_SUBJECT_MAX_BYTES, 512);
    assert.equal(STABLE_USER_SUBJECT_PATTERN.test(STABLE), true);
    assert.equal(STABLE_USER_SUBJECT_PATTERN.test("usr_abcdefghijklmno"), false);
    assert.equal(STABLE_USER_SUBJECT_PATTERN.test("usr_abcdefghijklmn/p"), false);
});

test("toGuestName slugs a name and falls back to local", () => {
    assert.equal(toGuestName("guest:Alice Smith"), "alice-smith");
    assert.equal(toGuestName("  --Bob!!  "), "bob");
    assert.equal(toGuestName("Zoë"), "zo");
    assert.equal(toGuestName("guest:guest:x"), "guest-x");
    assert.equal(toGuestName("a.b_c-d"), "a.b_c-d");
    for (const name of [null, undefined, "", "!!!", "guest:"]) {
        assert.equal(toGuestName(name), "local");
    }
});

test("toDisplayName title-cases the guest name parts", () => {
    assert.equal(toDisplayName("alice-smith"), "Alice Smith");
    assert.equal(toDisplayName("guest:john_doe.jr"), "John Doe Jr");
    assert.equal(toDisplayName(null), "Local");
});

test("createGuestAuth and createSignedOutAuth build the documented shapes", () => {
    assert.deepEqual(createGuestAuth("Alice Smith"), {
        displayName: "Alice Smith",
        isAuthenticated: false,
        isGuest: true,
        isSignedIn: false,
        provider: "guest",
        userId: "guest:alice-smith"
    });
    assert.deepEqual(createGuestAuth(undefined).userId, "guest:local");
    assert.deepEqual(createSignedOutAuth(), {
        displayName: "Signed out",
        isAuthenticated: false,
        isGuest: false,
        isSignedIn: false,
        provider: null,
        userId: null
    });
});

test("auth predicates and requireSignedIn", () => {
    const signedIn: SignedInAuth = {
        displayName: "Ada",
        isAuthenticated: true,
        isGuest: false,
        isSignedIn: true,
        provider: "local",
        userId: STABLE
    };
    const guest = createGuestAuth("x");
    const signedOut = createSignedOutAuth();
    assert.equal(isGuestAuth(guest), true);
    assert.equal(isGuestAuth(signedIn), false);
    assert.equal(isSignedInAuth(signedIn), true);
    assert.equal(isSignedInAuth(signedOut), false);
    assert.equal(requireSignedIn(signedIn), signedIn);
    for (const auth of [guest, signedOut]) {
        assert.throws(() => requireSignedIn(auth), (error: unknown) => error instanceof Error && error.message === "Sign in to continue.");
    }
});

test("decodeBase64UrlJson returns plain objects only", () => {
    assert.deepEqual(decodeBase64UrlJson(encode({ a: 1, nested: { b: [2] } })), { a: 1, nested: { b: [2] } });
    for (const segment of [
        encode([1, 2]),
        encode("text"),
        encode(null),
        "",
        `${encode({ a: 1 })}=`,
        "ab+c",
        Buffer.from("not json").toString("base64url"),
        Buffer.from([0xff, 0xfe, 0xfd]).toString("base64url"),
        "A".repeat(65537)
    ]) {
        assert.equal(decodeBase64UrlJson(segment), null);
    }
});

test("decodeIdentityClaims reads the payload of a three-part token without verifying it", () => {
    assert.deepEqual(decodeIdentityClaims(token({ sub: "s", exp: 1 })), { sub: "s", exp: 1 });
    for (const value of [null, undefined, "", "a.b", "a.b.c.d", `x.${encode([1])}.y`, `x.${"A".repeat(65536)}.y`]) {
        assert.equal(decodeIdentityClaims(value), null);
    }
    assert.equal(decodeIdentityClaims(5 as unknown as string), null);
});

test("stableSubjectFromClaims requires a stable subject in version 2 claims", () => {
    assert.equal(stableSubjectFromClaims(null), undefined);
    assert.equal(stableSubjectFromClaims({ sub: STABLE }), undefined);
    assert.equal(stableSubjectFromClaims({ sub: "usr_short" }), undefined);
    assert.equal(stableSubjectFromClaims({ sub: "acct-123456789012345678" }), undefined);
    assert.equal(stableSubjectFromClaims({ nook_sub: STABLE }), undefined);
    assert.equal(stableSubjectFromClaims(claims({ nook_sub: 5, sub: STABLE })), undefined);
    assert.equal(stableSubjectFromClaims({ identity_version: 2, sub: STABLE }), undefined);
    assert.equal(stableSubjectFromClaims({ identity_version: 2, nook_sub: STABLE, sub: "other" }), STABLE);
});

test("isWellFormedUnicodeScalarString rejects lone surrogates", () => {
    assert.equal(isWellFormedUnicodeScalarString("abc"), true);
    assert.equal(isWellFormedUnicodeScalarString("😀"), true);
    assert.equal(isWellFormedUnicodeScalarString(""), true);
    for (const value of ["\ud83d", "\ude00", "\ud83dx", "x\udc00y"]) {
        assert.equal(isWellFormedUnicodeScalarString(value), false);
    }
});

test("parseIdentitySubject bounds subjects by UTF-8 bytes and keeps them untrimmed", () => {
    assert.equal(parseIdentitySubject(" x "), " x ");
    assert.equal(parseIdentitySubject("a".repeat(512)), "a".repeat(512));
    assert.equal(parseIdentitySubject("é".repeat(256)), "é".repeat(256));
    for (const value of [undefined, null, 5, "", "   ", "\ud800", "a".repeat(513), "é".repeat(257)]) {
        assert.equal(parseIdentitySubject(value), null);
    }
});

test("parseIdentityProvider accepts lowercase provider names and never guest", () => {
    for (const value of ["local", "example-idp", "a", `a${"b".repeat(31)}`]) {
        assert.equal(parseIdentityProvider(value), value);
    }
    for (const value of [undefined, null, 5, "", "guest", "Local", "1idp", "-idp", "has space", "a:b", `a${"b".repeat(32)}`]) {
        assert.equal(parseIdentityProvider(value), null);
    }
    assert.equal(accountIdentityId("local", STABLE), `local:${STABLE}`);
});
