// Breaks one client behaviour at a time in the built dist/ JS, checks that the
// matching client test file fails, then restores the file. Run after `pnpm build`:
// node tests/client/mutation-check.mjs
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const MUTANTS = [
    ["dist/client/internal.js", 'typeof parsed.requestPii !== "boolean" || ', "", "auth-identity"],
    ["dist/client/auth.js", 'candidate.guestUserId !== null &&\n            typeof candidate.guestUserId !== "string"', "false", "auth-transaction"],
    ["dist/_core/protocol.js", "MAX_IN_FLIGHT_WRITES_PER_CONNECTION = 4", "MAX_IN_FLIGHT_WRITES_PER_CONNECTION = 5", "write-queue"],
    ["dist/client/transport.js", "export const MAX_QUEUED_WRITES = 1000", "export const MAX_QUEUED_WRITES = 1001", "write-queue"],
    ["dist/client/auth.js", '"code_challenge_method", "S256"', '"code_challenge_method", "plain"', "auth-pkce"],
    ["dist/client/auth.js", "if (parsed.origin !== window.location.origin) {\n            return null;", "if (false) {\n            return null;", "auth-pkce"],
    ["dist/client/internal.js", 'AUTH_STORAGE_KEY = "nook_identity"', 'AUTH_STORAGE_KEY = "nook_identity_v2"', "auth-callback"],
    ["dist/client/auth.js", 'void fetch(new URL("/revoke", grant.authBaseUrl)', 'void fetch(new URL("/revoked", grant.authBaseUrl)', "auth-callback"],
    ["dist/client/internal.js", "? receivedAt + (claims.exp - claims.iat) * 1000", "? claims.exp * 1000", "auth-identity"],
    ["dist/client/telemetry.js", "FLUSH_INTERVAL_MS = 30_000", "FLUSH_INTERVAL_MS = 20_000", "client-timings"],
    ["dist/client/version-watch.js", "CHECK_GAP_MS = 10_000", "CHECK_GAP_MS = 5_000", "version-watch"],
    ["dist/client/optimistic.js", "MAX_STEPS = 10_000", "MAX_STEPS = 20_000", "optimistic"],
    ["dist/client/optimistic.js", "this.#pending.splice(index, 1);\n                this.#rebuild();\n                // Views show", "this.#rebuild();\n                // Views show", "optimistic"],
    ["dist/client/transport.js", "const extended = { ...body, ackAfterRefresh: true };", "const extended = { ...body };", "optimistic-transport"],
    ["dist/client/transport.js", "message.version.sequence !== message.base.sequence + 1", "message.version.sequence !== message.base.sequence + 2", "optimistic-transport"],
    ["dist/client/transport.js", "const TOKEN_SWAP_REPLY_MS = 10_000;", "const TOKEN_SWAP_REPLY_MS = 5_000;", "transport-auth"],
    ["dist/client/transport.js", 'socket = token ? new WebSocket(url, WEBSOCKET_AUTH_PROTOCOL) : new WebSocket(url);', 'socket = new WebSocket(url);', "transport-auth"],
    ["dist/client/webmcp.js", "{ annotations: { readOnlyHint: true } }", "{ annotations: { readOnlyHint: false } }", "client-webmcp"],
    ["dist/client/webmcp.js", "const modelContext = fromDocument ?? fromNavigator;", "const modelContext = fromNavigator ?? fromDocument;", "client-webmcp"],
    ["dist/client/router.js", "pathnameSegments.slice(index).map(decodeRouteSegment).join(\"/\")", "pathnameSegments.slice(index).join(\"/\")", "router"],
    ["dist/client/router.js", "!event.metaKey &&", "", "router"],
    ["dist/client/storage.js", "{ Authorization: `Bearer ${token}` }", "{ Authorization: `Token ${token}` }", "storage"],
    ["dist/client/storage.js", "response.status !== 404", "response.status !== 410", "storage"],
    ["dist/client/hooks.js", "pagination: { cursor, numItems }", "pagination: { cursor, size: numItems }", "hooks"],
    ["dist/client/create-client.js", "        disableOptimisticUpdates();", "        undefined;", "hooks"],
    ["dist/client/error-boundary.js", '"The app query failed"', '"Something went wrong"', "hooks"]
];

let survivors = 0;
for (const [file, from, to, area] of MUTANTS) {
    const original = readFileSync(file, "utf8");
    if (original.split(from).length !== 2) throw new Error(`${file}: expected exactly one match for ${JSON.stringify(from)}`);
    writeFileSync(file, original.replace(from, to));
    let failed = false;
    try {
        execFileSync(process.execPath, ["--import", "./tests/helpers/guard.ts", "--test", `tests/client/${area}.test.ts`], { stdio: "pipe", timeout: 60_000 });
    }
    catch {
        failed = true;
    }
    finally {
        writeFileSync(file, original);
    }
    if (!failed) survivors += 1;
    console.log(`${failed ? "killed  " : "SURVIVED"} ${area.padEnd(21)} ${file}: ${from.split("\n")[0].slice(0, 70)}`);
}
console.log(`${MUTANTS.length - survivors}/${MUTANTS.length} mutants killed`);
process.exit(survivors === 0 ? 0 : 1);
