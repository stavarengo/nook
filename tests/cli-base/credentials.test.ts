import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { beforeEach, describe, test } from "node:test";
import {
    canonicalControlApiUrl, configuredControlApiUrl, defaultArtifactPath, controlApiUrl,
    isLocalHostname, normalizeAppUrl, readAppBinding, writeAppBinding
} from "../../dist/cli/control-api.js";
import {
    clearSavedSignIn, authorizationHeaders, tokenForApi, saveSignIn
} from "../../dist/cli/credentials.js";
import { openUrlInBrowser } from "../../dist/cli/browser.js";
import { serverAuthCommand } from "../../dist/cli/auth-command.js";
import { openedUrls } from "../helpers/guard.ts";
import { makeTempDir } from "./helpers.ts";

const LOCAL = "http://localhost:8787";
const NO_SERVER = "No Nook server is configured. Pass --api <url>, set NOOK_API=<url>, or sign in once with nook auth login --api <url> so later commands use that server.";
const authDir = () => join(homedir(), ".nook");
const authFile = () => join(authDir(), "credentials.json");
const mode = (path: string) => statSync(path).mode & 0o777;

beforeEach(() => {
    rmSync(authDir(), { force: true, recursive: true });
});

describe("saved sign-in file", () => {
    test("a saved profile is keyed by canonical origin, owner-only, and written as pretty JSON", async () => {
        await saveSignIn({ api: "https://API.example.test/", token: "tok_a", updatedAt: "2026-11-21T10:00:00.000Z", user: { login: "ada" } });
        assert.equal(readFileSync(authFile(), "utf8"), `{
  "profiles": {
    "https://api.example.test": {
      "api": "https://api.example.test",
      "token": "tok_a",
      "updatedAt": "2026-11-21T10:00:00.000Z",
      "user": {
        "login": "ada"
      }
    }
  }
}
`);
        assert.equal(mode(authFile()), 0o600);
        assert.equal(mode(authDir()), 0o700);
        assert.deepEqual(readdirSync(authDir()), ["credentials.json"]);
    });

    test("profiles for different origins live side by side", async () => {
        await saveSignIn({ api: "https://api.example.test", token: "tok_a", updatedAt: "t" });
        await saveSignIn({ api: `${LOCAL}/`, token: "tok_local", updatedAt: "t" });
        assert.equal(await tokenForApi("https://api.example.test", {}), "tok_a");
        assert.equal(await tokenForApi(LOCAL, {}), "tok_local");
        assert.equal(await tokenForApi("http://127.0.0.1:8787", {}), "");
    });

    test("an existing loose-permission file is replaced by an owner-only one", async () => {
        mkdirSync(authDir(), { recursive: true });
        writeFileSync(authFile(), '{"profiles":{}}', { mode: 0o644 });
        assert.equal(mode(authFile()), 0o644);
        await saveSignIn({ api: LOCAL, token: "tok_new", updatedAt: "t" });
        assert.equal(mode(authFile()), 0o600);
        assert.deepEqual(readdirSync(authDir()), ["credentials.json"]);
    });

    test("clearing a profile reports whether one was there and keeps the others", async () => {
        await saveSignIn({ api: "https://api.example.test", token: "tok_a", updatedAt: "t" });
        await saveSignIn({ api: LOCAL, token: "tok_local", updatedAt: "t" });
        assert.equal(await clearSavedSignIn(`${LOCAL}/`), true);
        assert.equal(await clearSavedSignIn(LOCAL), false);
        assert.equal(await tokenForApi("https://api.example.test", {}), "tok_a");
        assert.equal(await tokenForApi(LOCAL, {}), "");
    });

    test("clearing with no file still writes an empty, owner-only file", async () => {
        assert.equal(await clearSavedSignIn("https://api.example.test"), false);
        assert.equal(readFileSync(authFile(), "utf8"), '{\n  "profiles": {}\n}\n');
        assert.equal(mode(authFile()), 0o600);
    });

    test("a file without a profiles object reads as signed out", async () => {
        mkdirSync(authDir(), { recursive: true });
        for (const contents of ["null", "[]", '{"profiles":"tok"}', '{"other":1}']) {
            writeFileSync(authFile(), contents);
            assert.equal(await tokenForApi("https://api.example.test", {}), "");
        }
    });

    test("invalid JSON is reported without echoing the file's bytes", async () => {
        mkdirSync(authDir(), { recursive: true });
        writeFileSync(authFile(), '{"profiles":{"https://api.example.test":{"token":"secret-token-bytes"');
        await assert.rejects(tokenForApi("https://api.example.test", {}), (error: Error) => {
            assert.equal(error.message, `Unable to read the saved sign-ins at ${authFile()}: invalid JSON. Delete that file and sign in again.`);
            assert.equal(error.message.includes("secret-token-bytes"), false);
            return true;
        });
    });

    test("authorizationHeaders sends the saved token as a bearer token", async () => {
        assert.deepEqual(await authorizationHeaders("https://api.example.test"), {});
        await saveSignIn({ api: "https://api.example.test", token: "tok_a", updatedAt: "t" });
        assert.deepEqual(await authorizationHeaders("https://api.example.test"), { Authorization: "Bearer tok_a" });
    });
});

describe("NOOK_TOKEN", () => {
    test("wins over a saved profile for the origin NOOK_API names", async () => {
        await saveSignIn({ api: "https://api.example.test", token: "tok_saved", updatedAt: "t" });
        assert.equal(await tokenForApi("https://api.example.test", { NOOK_API: "https://api.example.test/", NOOK_TOKEN: "tok_env" }), "tok_env");
        assert.equal(await tokenForApi("https://api.example.test", { NOOK_TOKEN: "" }), "tok_saved");
    });

    test("is refused for any other origin unless NOOK_TOKEN_API names it", async () => {
        await assert.rejects(tokenForApi("https://api.example.test", { NOOK_TOKEN: "tok_env" }), /^Error: Refusing to send NOOK_TOKEN to https:\/\/api\.example\.test,/);
        await assert.rejects(tokenForApi(LOCAL, { NOOK_API: "https://api.example.test", NOOK_TOKEN: "tok_env" }), {
            message: "Refusing to send NOOK_TOKEN to http://localhost:8787, which is not the origin the token was issued for. Set NOOK_TOKEN_API=http://localhost:8787 to authorize this origin, or unset NOOK_TOKEN."
        });
        assert.equal(await tokenForApi(LOCAL, { NOOK_TOKEN: "tok_env", NOOK_TOKEN_API: `${LOCAL}/` }), "tok_env");
    });

    test("NOOK_TOKEN_API pins the token away from the NOOK_API origin too", async () => {
        await assert.rejects(tokenForApi("https://api.example.test/", { NOOK_API: "https://api.example.test", NOOK_TOKEN: "tok_env", NOOK_TOKEN_API: LOCAL }), {
            message: "Refusing to send NOOK_TOKEN to https://api.example.test/, which is not the origin the token was issued for. Set NOOK_TOKEN_API=https://api.example.test to authorize this origin, or unset NOOK_TOKEN."
        });
    });

    test("an invalid NOOK_TOKEN_API fails the origin check", async () => {
        await assert.rejects(tokenForApi("https://api.example.test", { NOOK_TOKEN: "tok_env", NOOK_TOKEN_API: "http://api.example.test" }), {
            message: '--api got "http://api.example.test", which is not a bare origin. Pass an HTTPS origin with no credentials, path, query, or fragment, like --api https://api.example.com. HTTP is allowed only for localhost.'
        });
    });

    test("authorizationHeaders reads it from the process environment", async () => {
        process.env.NOOK_TOKEN = "tok_env";
        process.env.NOOK_API = "https://api.example.test";
        try {
            assert.deepEqual(await authorizationHeaders("https://api.example.test"), { Authorization: "Bearer tok_env" });
            await assert.rejects(authorizationHeaders(LOCAL), /^Error: Refusing to send NOOK_TOKEN to http:\/\/localhost:8787/);
        }
        finally {
            delete process.env.NOOK_TOKEN;
            delete process.env.NOOK_API;
        }
    });
});

describe("API origin validation", () => {
    test("accepts HTTPS origins and HTTP only for local hosts", () => {
        assert.equal(canonicalControlApiUrl("https://API.Example.test:443/"), "https://api.example.test");
        assert.equal(canonicalControlApiUrl("https://api.example.com:8443"), "https://api.example.com:8443");
        for (const local of ["http://localhost:8787", "http://127.0.0.1:1", "http://[::1]:8787", "http://api.localhost"]) {
            assert.equal(canonicalControlApiUrl(local), local);
        }
        assert.equal(canonicalControlApiUrl(""), "");
        assert.equal(canonicalControlApiUrl(undefined), "");
    });

    test("rejects anything that is not a bare origin", () => {
        for (const value of ["http://api.example.test", "http://127.0.0.2", "https://user:pass@api.example.test", "https://api.example.test/v1", "https://api.example.test?x=1", "https://api.example.test/#top", "ftp://api.example.test"]) {
            assert.throws(() => canonicalControlApiUrl(value), {
                message: `--api got ${JSON.stringify(value)}, which is not a bare origin. Pass an HTTPS origin with no credentials, path, query, or fragment, like --api https://api.example.com. HTTP is allowed only for localhost.`
            }, value);
        }
    });

    test("rejects text that is not a URL", () => {
        assert.throws(() => canonicalControlApiUrl("api.example.test"), {
            message: '--api got "api.example.test", which is not a URL. Pass an origin like --api https://api.example.com.'
        });
    });

    test("controlApiUrl reads --api, then NOOK_API, then the only saved sign-in, and otherwise fails", async () => {
        assert.throws(() => controlApiUrl([]), { message: NO_SERVER });
        assert.equal(configuredControlApiUrl([]), "");
        process.env.NOOK_API = "";
        assert.throws(() => controlApiUrl([]), { message: NO_SERVER });
        process.env.NOOK_API = `${LOCAL}/`;
        try {
            assert.equal(controlApiUrl([]), LOCAL);
            assert.equal(controlApiUrl(["--api", "https://api.example.com"]), "https://api.example.com");
        }
        finally {
            delete process.env.NOOK_API;
        }
        assert.throws(() => controlApiUrl(["--api="]), { message: "--api needs a value. Write it as --api <value> or --api=<value>." });
        assert.throws(() => controlApiUrl(["--api", "https://api.example.test/v1"]), /^Error: --api got "https:\/\/api.example.test\/v1", which is not a bare origin/);
        await saveSignIn({ api: "https://api.example.test/", token: "tok_a", updatedAt: "t" });
        assert.equal(controlApiUrl([]), "https://api.example.test");
        await saveSignIn({ api: LOCAL, token: "tok_local", updatedAt: "t" });
        assert.throws(() => controlApiUrl([]), {
            message: `You are signed in to several Nook servers (https://api.example.test, ${LOCAL}), so this command does not know which one to use. Pass --api <url> or set NOOK_API=<url>.`
        });
        assert.equal(configuredControlApiUrl([]), "");
        assert.equal(controlApiUrl(["--api", LOCAL]), LOCAL);
    });

    test("isLocalHostname and normalizeAppUrl", () => {
        for (const host of ["localhost", "127.0.0.1", "::1", "[::1]", "app.localhost"]) assert.equal(isLocalHostname(host), true, host);
        for (const host of ["127.0.0.2", "localhost.example", "example.test"]) assert.equal(isLocalHostname(host), false, host);
        assert.equal(normalizeAppUrl(undefined), "");
        assert.equal(normalizeAppUrl("https://todo.example.test/"), "https://todo.example.test");
        assert.equal(normalizeAppUrl("https://todo.example.test/a//"), "https://todo.example.test/a");
        assert.equal(normalizeAppUrl("not a url//"), "not a url");
    });
});

describe("app binding and artifact paths", () => {
    test("nook.json holds only the app id", async () => {
        const dir = makeTempDir();
        assert.equal(await readAppBinding(dir), null);
        await writeAppBinding(dir, { appId: "app_9" });
        assert.equal(readFileSync(join(dir, "nook.json"), "utf8"), '{\n  "appId": "app_9"\n}\n');
        writeFileSync(join(dir, "nook.json"), '{"appId":"  app_7 ","extra":true}');
        assert.deepEqual(await readAppBinding(dir), { appId: "app_7" });
    });

    test("a malformed nook.json names the file and the fix", async () => {
        const dir = makeTempDir();
        for (const contents of ['{"appId":"  "}', "[]", "null", '{"appId":7}', '{"unknown":"app_7"}', '{"appId":"wrong_7"}']) {
            writeFileSync(join(dir, "nook.json"), contents);
            await assert.rejects(readAppBinding(dir), {
                message: `Unable to read the app binding at ${join(dir, "nook.json")}: Expected an app id like {"appId": "app_123"}. Fix the file to update the existing app, or delete it to create a new app. Then run nook deploy again.`
            }, contents);
        }
        writeFileSync(join(dir, "nook.json"), "{");
        await assert.rejects(readAppBinding(dir), (error: Error) =>
            error.message.startsWith(`Unable to read the app binding at ${join(dir, "nook.json")}: `) &&
            error.message.endsWith(". Fix the file to update the existing app, or delete it to create a new app. Then run nook deploy again."));
    });

    test("defaultArtifactPath lands under .nook/artifacts of the working directory", () => {
        assert.equal(defaultArtifactPath("/srv/apps/todo"), resolve(process.cwd(), ".nook/artifacts/todo.json"));
    });
});

describe("auth login and the browser", () => {
    const hostile = [
        "file:///etc/passwd", "javascript:alert(1)", "data:text/html,x", "ms-settings:", "vscode://file/etc/passwd", "smb://host/share", "\\\\host\\share",
        "-a", "--help", "http://nook.example.test/cli/approve", "http://127.0.0.2/cli/approve", "https://user:secret@nook.example.test/cli/approve", "not a url"
    ];

    test("the browser opener takes https addresses, and http only on this machine", async () => {
        for (const url of hostile) {
            await assert.rejects(openUrlInBrowser(url), /nook opens only/, url);
        }
        const before = openedUrls.length;
        for (const url of ["https://nook.example.test/cli/approve", "http://127.0.0.1:8080/cli/approve", "http://localhost/cli/approve"]) {
            await openUrlInBrowser(url);
        }
        assert.deepEqual(openedUrls.slice(before), ["https://nook.example.test/cli/approve", "http://127.0.0.1:8080/cli/approve", "http://localhost/cli/approve"]);
    });

    test("nook auth login stops, and opens nothing, when the server sends a sign-in address it would not open", async () => {
        let verificationUrl = "";
        const stand = createServer((req, res) => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(req.url === "/v1/auth/cli-sessions"
                ? { code: "ABCD-EFGH", expiresAt: new Date(Date.now() + 60_000).toISOString(), intervalSeconds: 1, pollSecret: "p", sessionId: "s", verificationUrl }
                : { status: "approved", token: "nook_session_x", user: { login: "robin" } }));
        });
        await new Promise<void>((resolve) => stand.listen(0, "127.0.0.1", resolve));
        const api = `http://127.0.0.1:${(stand.address() as AddressInfo).port}`;
        const log = console.log;
        console.log = () => undefined;
        try {
            const before = openedUrls.length;
            for (const url of hostile) {
                verificationUrl = url;
                await assert.rejects(serverAuthCommand(["login", "--api", api]), /sent the sign-in address .* which nook does not open/, url);
                await assert.rejects(serverAuthCommand(["login", "--json", "--api", api]), /sent the sign-in address .* which nook does not open/, `${url} with --json`);
            }
            assert.equal(openedUrls.length, before, "nothing was opened");
            verificationUrl = `${api}/cli/approve`;
            assert.equal(await serverAuthCommand(["login", "--api", api]), true);
            assert.deepEqual(openedUrls.slice(before), [verificationUrl]);
        }
        finally {
            console.log = log;
            stand.close();
        }
    });
});
