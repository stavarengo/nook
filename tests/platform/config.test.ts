import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, test } from "node:test";
import { takeOwnerBootstrap } from "../../dist/platform/bootstrap.js";
import { ConfigError, DEFAULT_LIMITS, parseConfig } from "../../dist/platform/config.js";
import { makeTempDir, passwordFile } from "./helpers.ts";

const base = { NOOK_PUBLIC_URL: "https://nook.example.test", NOOK_APP_URL_TEMPLATE: "https://{app}-nook.example.test" };

function refusal(env: Record<string, string | undefined>): ConfigError {
    try {
        parseConfig(env);
    }
    catch (error) {
        assert.ok(error instanceof ConfigError, String(error));
        return error;
    }
    assert.fail("parseConfig accepted the settings");
}

describe("parseConfig", () => {
    test("derives the three origins from NOOK_PUBLIC_URL and fills the defaults", () => {
        const config = parseConfig({ ...base, NOOK_PUBLIC_URL: "https://Nook.Example.Test/" });
        assert.deepEqual(config.origins, { console: "https://nook.example.test", api: "https://nook.example.test", signIn: "https://nook.example.test" });
        assert.equal(config.dataDir, "/data");
        assert.equal(config.port, 8080);
        assert.deepEqual(config.limits, DEFAULT_LIMITS);
        assert.equal(config.appUrlTemplate.template, "https://{app}-nook.example.test");
        assert.equal(config.allowLoopbackClients, false);
        assert.equal(config.allowGuestUploads, false);
        assert.equal(config.trustedProxy, false);
    });

    test("keeps the API and sign-in origins apart when they are set", () => {
        const config = parseConfig({ ...base, NOOK_CONTROL_API_URL: "https://api.example.test", NOOK_SIGN_IN_URL: "https://login.example.test:8443", NOOK_PORT: "0", NOOK_DATA_DIR: "/srv/nook", NOOK_LIMIT_APP_ROWS: "500", NOOK_ALLOW_LOOPBACK_CLIENTS: "true", NOOK_ALLOW_GUEST_UPLOADS: "1", NOOK_TRUSTED_PROXY: "TRUE" });
        assert.deepEqual(config.origins, { console: "https://nook.example.test", api: "https://api.example.test", signIn: "https://login.example.test:8443" });
        assert.equal(config.port, 0);
        assert.equal(config.dataDir, "/srv/nook");
        assert.equal(config.limits.appRows, 500);
        assert.equal(config.allowLoopbackClients, true);
        assert.equal(config.allowGuestUploads, true);
        assert.equal(config.trustedProxy, true);
    });

    test("maps slugs to app origins and back, and nothing else", () => {
        const { appUrlTemplate } = parseConfig(base);
        assert.equal(appUrlTemplate.originFor("notes"), "https://notes-nook.example.test");
        assert.equal(appUrlTemplate.slugFromHost("notes-nook.example.test"), "notes");
        assert.equal(appUrlTemplate.slugFromHost("NOTES-nook.example.test"), "notes");
        assert.equal(appUrlTemplate.slugFromHost("notes-nook.example.test:443"), null);
        assert.equal(appUrlTemplate.slugFromHost("a.b-nook.example.test"), null);
        assert.equal(appUrlTemplate.slugFromHost("-nook.example.test"), null);
        assert.equal(appUrlTemplate.slugFromHost("nook.example.test"), null);
        assert.throws(() => appUrlTemplate.originFor("Not a slug"), /Invalid app slug/);
        const withPort = parseConfig({ ...base, NOOK_APP_URL_TEMPLATE: "https://{app}.apps.example.test:8443" }).appUrlTemplate;
        assert.equal(withPort.slugFromHost("notes.apps.example.test:8443"), "notes");
        assert.equal(withPort.slugFromHost("notes.apps.example.test"), null);
    });

    const refused: [string, Record<string, string | undefined>, string, RegExp][] = [
        ["a missing public URL", { ...base, NOOK_PUBLIC_URL: undefined }, "NOOK_PUBLIC_URL", /is required/],
        ["a public URL that is not a URL", { ...base, NOOK_PUBLIC_URL: "nook.example.test" }, "NOOK_PUBLIC_URL", /is not a URL/],
        ["a public URL over http", { ...base, NOOK_PUBLIC_URL: "http://nook.example.test" }, "NOOK_PUBLIC_URL", /must use https/],
        ["a public URL with a query", { ...base, NOOK_PUBLIC_URL: "https://nook.example.test/?x=1" }, "NOOK_PUBLIC_URL", /bare origin/],
        ["a switch that is neither true nor false", { ...base, NOOK_ALLOW_LOOPBACK_CLIENTS: "yes" }, "NOOK_ALLOW_LOOPBACK_CLIENTS", /must be true or false/],
        ["a public URL with credentials", { ...base, NOOK_PUBLIC_URL: "https://me:pw@nook.example.test" }, "NOOK_PUBLIC_URL", /bare origin/],
        ["an API URL with a path", { ...base, NOOK_CONTROL_API_URL: "https://nook.example.test/api" }, "NOOK_CONTROL_API_URL", /bare origin/],
        ["a missing template", { ...base, NOOK_APP_URL_TEMPLATE: undefined }, "NOOK_APP_URL_TEMPLATE", /is required/],
        ["a template without {app}", { ...base, NOOK_APP_URL_TEMPLATE: "https://apps.example.test" }, "NOOK_APP_URL_TEMPLATE", /exactly once/],
        ["a template with {app} twice", { ...base, NOOK_APP_URL_TEMPLATE: "https://{app}-{app}.example.test" }, "NOOK_APP_URL_TEMPLATE", /exactly once/],
        ["a template over http", { ...base, NOOK_APP_URL_TEMPLATE: "http://{app}-nook.example.test" }, "NOOK_APP_URL_TEMPLATE", /must use https/],
        ["a template with a path", { ...base, NOOK_APP_URL_TEMPLATE: "https://{app}-nook.example.test/app" }, "NOOK_APP_URL_TEMPLATE", /bare origin/],
        ["a template with {app} in the path", { ...base, NOOK_APP_URL_TEMPLATE: "https://nook.example.test/{app}" }, "NOOK_APP_URL_TEMPLATE", /bare origin/],
        ["a template with {app} past the first label", { ...base, NOOK_APP_URL_TEMPLATE: "https://apps.{app}.example.test" }, "NOOK_APP_URL_TEMPLATE", /first label/],
        ["a template that is only {app}", { ...base, NOOK_APP_URL_TEMPLATE: "https://{app}" }, "NOOK_APP_URL_TEMPLATE", /first label/],
        ["a template that can produce the console origin", { ...base, NOOK_APP_URL_TEMPLATE: "https://{app}.example.test" }, "NOOK_APP_URL_TEMPLATE", /platform origin https:\/\/nook\.example\.test \(from NOOK_PUBLIC_URL\) for an app named "nook"/],
        ["a template that can produce the API origin", { ...base, NOOK_CONTROL_API_URL: "https://api-nook.example.test" }, "NOOK_APP_URL_TEMPLATE", /\(from NOOK_CONTROL_API_URL\) for an app named "api"/],
        ["a template that can produce the sign-in origin", { ...base, NOOK_SIGN_IN_URL: "https://login.example.test", NOOK_APP_URL_TEMPLATE: "https://{app}.example.test", NOOK_PUBLIC_URL: "https://a.b.example.test" }, "NOOK_APP_URL_TEMPLATE", /\(from NOOK_SIGN_IN_URL\)/],
        ["a port that is not a number", { ...base, NOOK_PORT: "80a" }, "NOOK_PORT", /whole number from 0 through 65535/],
        ["a port out of range", { ...base, NOOK_PORT: "65536" }, "NOOK_PORT", /whole number/],
        ["a zero limit", { ...base, NOOK_LIMIT_APP_ROWS: "0" }, "NOOK_LIMIT_APP_ROWS", /whole number from 1/],
        ["a fractional limit", { ...base, NOOK_LIMIT_ARTIFACT_BYTES: "1.5" }, "NOOK_LIMIT_ARTIFACT_BYTES", /whole number/]
    ];
    for (const [name, env, variable, message] of refused) {
        test(`refuses ${name}, naming ${variable}`, () => {
            const error = refusal(env);
            assert.equal(error.variable, variable);
            assert.ok(error.message.startsWith(`${variable} `), error.message);
            assert.match(error.message, message);
        });
    }

    test("a template on another port than the platform does not collide with it", () => {
        const config = parseConfig({ ...base, NOOK_APP_URL_TEMPLATE: "https://{app}.example.test:8443" });
        assert.equal(config.appUrlTemplate.slugFromHost("nook.example.test"), null);
    });
});

describe("takeOwnerBootstrap", () => {
    test("returns null and leaves other settings when no owner variable is set", () => {
        const env: NodeJS.ProcessEnv = { NOOK_PUBLIC_URL: "https://nook.example.test" };
        assert.equal(takeOwnerBootstrap(env), null);
        assert.deepEqual(env, { NOOK_PUBLIC_URL: "https://nook.example.test" });
    });

    test("reads the password from a file and removes every owner variable", () => {
        const dir = makeTempDir();
        const env: NodeJS.ProcessEnv = { NOOK_OWNER_LOGIN: " Robin ", NOOK_OWNER_PASSWORD_FILE: passwordFile(dir, "a long enough secret"), OTHER: "kept" };
        assert.deepEqual(takeOwnerBootstrap(env), { login: "robin", password: "a long enough secret" });
        assert.deepEqual(env, { OTHER: "kept" });
    });

    const refused: [string, (dir: string) => NodeJS.ProcessEnv, string, RegExp][] = [
        ["a password without a login", () => ({ NOOK_OWNER_PASSWORD: "a long enough secret" }), "NOOK_OWNER_LOGIN", /is required when/],
        ["a login that is not valid", () => ({ NOOK_OWNER_LOGIN: "has space", NOOK_OWNER_PASSWORD: "a long enough secret" }), "NOOK_OWNER_LOGIN", /not a valid login/],
        ["a login without a password", () => ({ NOOK_OWNER_LOGIN: "robin" }), "NOOK_OWNER_PASSWORD", /is required with NOOK_OWNER_LOGIN/],
        ["both password variables", (dir) => ({ NOOK_OWNER_LOGIN: "robin", NOOK_OWNER_PASSWORD: "a long enough secret", NOOK_OWNER_PASSWORD_FILE: passwordFile(dir) }), "NOOK_OWNER_PASSWORD_FILE", /both set/],
        ["a short password", () => ({ NOOK_OWNER_LOGIN: "robin", NOOK_OWNER_PASSWORD: "short" }), "NOOK_OWNER_PASSWORD", /shorter than 12 characters/],
        ["a short password in a file", (dir) => ({ NOOK_OWNER_LOGIN: "robin", NOOK_OWNER_PASSWORD_FILE: passwordFile(dir, "short") }), "NOOK_OWNER_PASSWORD_FILE", /holds a password that is shorter/],
        ["a password file that does not exist", (dir) => ({ NOOK_OWNER_LOGIN: "robin", NOOK_OWNER_PASSWORD_FILE: join(dir, "missing") }), "NOOK_OWNER_PASSWORD_FILE", /cannot be read: ENOENT/]
    ];
    for (const [name, makeEnv, variable, message] of refused) {
        test(`refuses ${name}, naming ${variable}, and still removes the variables`, () => {
            const env = makeEnv(makeTempDir());
            assert.throws(() => takeOwnerBootstrap(env), (error: unknown) => {
                assert.ok(error instanceof ConfigError);
                assert.equal(error.variable, variable);
                assert.match(error.message, message);
                return true;
            });
            assert.deepEqual(Object.keys(env).filter((key) => key.startsWith("NOOK_OWNER")), []);
        });
    }
});
