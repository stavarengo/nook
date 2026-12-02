// The real CLI against the real `nook serve` process. A small proxy in front of the server rewrites the Host header the way
// the reverse proxy does in production, so the CLI can use an http://127.0.0.1 --api address; this test acts as the browser.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { prepareDataDir } from "../../dist/platform/data-dir.js";
import { openPlatformDatabase } from "../../dist/platform/sqlite-stores.js";
import { PLATFORM, PLATFORM_HOST, formPost, platform, signInBrowser } from "./accounts-helpers.ts";
import { OWNER_PASSWORD, makeTempDir, passwordFile, runNook, serveEnv, spawnNook, startServe, stopServe, waitFor, type RunningServe } from "./helpers.ts";

const dir = makeTempDir();
const dataDir = join(dir, "data");
// Every CLI child shares this HOME, so a login saved by one is seen by the next.
const cliEnv = { HOME: join(dir, "home") };
let server: RunningServe;
let proxy: Server;
let api = "";

before(async () => {
    server = await startServe(serveEnv(dataDir, { NOOK_OWNER_LOGIN: "robin", NOOK_OWNER_PASSWORD_FILE: passwordFile(dir) }));
    proxy = createServer((incoming, outgoing) => {
        const upstream = request({ host: "127.0.0.1", port: server.port, method: incoming.method, path: incoming.url, headers: { ...incoming.headers, host: PLATFORM_HOST } }, (response) => {
            outgoing.writeHead(response.statusCode ?? 502, response.headers);
            response.pipe(outgoing);
        });
        upstream.on("error", () => outgoing.destroy());
        incoming.pipe(upstream);
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    api = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
});
after(async () => {
    proxy.close();
    await stopServe(server);
});

const nook = (args: string[], env: Record<string, string> = {}, cwd?: string) => runNook([...args, "--api", api], { ...cliEnv, ...env }, { cwd });
const savedToken = () => (JSON.parse(readFileSync(join(cliEnv.HOME, ".nook/credentials.json"), "utf8")) as { profiles: Record<string, { token: string }> }).profiles[api]?.token;

test("auth login, status, token create, list and revoke, and logout, with the approval done in the browser", async () => {
    const login = spawnNook(["auth", "login", "--api", api], cliEnv);
    const code = await waitFor(() => /^Type this code on that page: (\S+)$/m.exec(login.stdout())?.[1], 20_000);
    const opened = /^Opened (\S+)$/m.exec(login.stdout())?.[1];
    assert.equal(opened, `${PLATFORM}/cli/approve`);

    const cookie = await signInBrowser(server.port, "robin", OWNER_PASSWORD);
    const shown = await platform(server.port, new URL(opened).pathname, { headers: { cookie } });
    assert.match(shown.body, /<form method="post" action="\/cli\/approve">/);
    const approved = await formPost(server.port, "/cli/approve", { code }, { cookie });
    assert.equal(approved.status, 200);

    const loggedIn = await login.exited;
    assert.equal(loggedIn.code, 0, login.stderr());
    assert.match(login.stdout(), /Waiting for approval\.\.\.\nAuthenticated as robin\.\n$/);
    const sessionToken = savedToken();
    assert.match(String(sessionToken), /^nook_session_/);

    const status = await nook(["auth", "status"]);
    assert.equal(status.stdout, `Authenticated for ${api} as robin.\n`);

    const created = await nook(["token", "create", "--personal", "--name", "ci"]);
    assert.equal(created.code, 0, created.stderr);
    const once = /^Created token (\S+) "ci", for your whole account\. It is shown only now:\n(nook_personal_\S+)\n$/.exec(created.stdout);
    assert.ok(once, created.stdout);
    const personal = { id: once[1], token: once[2] };

    const database = openPlatformDatabase(prepareDataDir(dataDir));
    const owner = database.identity.findAccountByLogin("robin")!;
    const app = database.platform.createApp({ ownerId: owner.id, slug: "notes", name: "Notes" });
    database.close();
    const appDir = makeTempDir("app-");
    writeFileSync(join(appDir, "nook.json"), JSON.stringify({ appId: app.id }));
    const scopedRun = await nook(["token", "create", "--name", "deploy notes", "--json"], {}, appDir);
    assert.equal(scopedRun.code, 0, scopedRun.stderr);
    const scoped = JSON.parse(scopedRun.stdout) as { id: string; kind: string; appId: string };
    assert.deepEqual([scoped.kind, scoped.appId], ["app", app.id]);

    const table = (await nook(["token", "list"])).stdout.split("\n");
    assert.match(table[0], /^id +kind +name +app +last used +expires$/);
    assert.ok(table.some((line) => line.startsWith(`${personal.id}  personal  ci `)), table.join("\n"));
    assert.ok(table.some((line) => / session +\S.* \(this CLI\) /.test(line)), table.join("\n"));
    const listed = JSON.parse((await nook(["token", "list", "--json"])).stdout) as { tokens: { id: string; kind: string; current: boolean }[] };
    assert.deepEqual(listed.tokens.map((token) => [token.kind, token.current]).sort(), [["app", false], ["personal", false], ["session", true]]);

    const withPersonal = { NOOK_TOKEN: personal.token, NOOK_TOKEN_API: api };
    assert.equal((await nook(["auth", "status"], withPersonal)).stdout, `Authenticated for ${api} as robin.\n`);
    const revoked = await nook(["token", "revoke", personal.id]);
    assert.equal(revoked.stdout, `Revoked ${personal.id}.\n`);
    const refused = await nook(["auth", "status"], withPersonal);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /^nook auth status failed with HTTP 401: The server refused this credential: it is unknown, revoked or expired\. The CLI sent NOOK_TOKEN, which it uses instead of any sign-in\. Set NOOK_TOKEN to a working token/);

    const logout = await nook(["auth", "logout"]);
    assert.deepEqual([logout.code, logout.stdout, logout.stderr], [0, `Removed the saved sign-in for ${api}.\n`, ""]);
    assert.equal((await nook(["auth", "status"])).stdout.startsWith(`Not authenticated for ${api}.`), true);
    const old = await platform(server.port, "/v1/me", { headers: { authorization: `Bearer ${sessionToken}` } });
    assert.equal(old.status, 401);
});

test("auth login --json waits for the approval and prints only the result on standard output", async () => {
    const login = spawnNook(["auth", "login", "--api", api, "--json"], cliEnv);
    const code = await waitFor(() => /^Type this code on that page: (\S+)$/m.exec(login.stderr())?.[1], 20_000);
    const cookie = await signInBrowser(server.port, "robin", OWNER_PASSWORD);
    assert.equal((await formPost(server.port, "/cli/approve", { code }, { cookie })).status, 200);
    const exited = await login.exited;
    assert.equal(exited.code, 0, login.stderr());
    const result = JSON.parse(login.stdout()) as { api: string; authenticated: boolean; user: { login: string } };
    assert.deepEqual([result.api, result.authenticated, result.user.login], [api, true, "robin"]);
    assert.match(String(savedToken()), /^nook_session_/);
    assert.equal((await nook(["auth", "status"])).stdout, `Authenticated for ${api} as robin.\n`);
});
