// The console against the real server with every module: a browser's requests over HTTP, a real deployed app behind it.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { DiskStorageProvider } from "../../dist/disk-storage.js";
import { join } from "node:path";
import { parseConfig } from "../../dist/platform/config.js";
import { consoleModule } from "../../dist/platform/console/index.js";
import { hashSecret, issueCredential } from "../../dist/platform/credentials.js";
import { createLogger } from "../../dist/platform/log.js";
import { platformModules } from "../../dist/platform/modules.js";
import { hashPassword } from "../../dist/platform/passwords.js";
import { startPlatformServer } from "../../dist/platform/serve.js";
import { appStorageObjectKey } from "../../dist/storage.js";
import { Browser, deploy, makeApp, mutate } from "../apps/helpers.ts";
import { MEMBER_PASSWORD, PLATFORM, formPost, platform, sessionCookie, signInBrowser, startAccountsServer } from "./accounts-helpers.ts";
import { OWNER_PASSWORD, http, makeTempDir, type HttpResult } from "./helpers.ts";

const server = await startAccountsServer();
after(() => server.stop());
const { identity, platform: store } = server.services;

const journalSource = `import { app, mutation, query, string, table } from "nook/server";

export default app({
  name: "Journal",
  schema: { entries: table({ text: string() }) },
  queries: { list: query(async (ctx) => (await ctx.db.entries.withIndex("by_creation").collect()).map((entry) => entry.text)) },
  mutations: {
    write: mutation(async (ctx, text: string) => {
      ctx.log.warn(text, { detail: text });
      await ctx.db.entries.insert({ text });
      return true;
    })
  }
});
`;

const ownerToken = issueCredential(store, { ownerId: server.owner.id, kind: "personal", name: "test deploy" }).token;
const journal = await deploy(makeApp(journalSource), { port: server.port, token: ownerToken });
const journalSocket = await new Browser(server.port, journal.url).connect();
after(() => journalSocket.close());

/** A second owner with an app of their own, to show one owner cannot reach another's. */
const other = identity.createAccount({ login: "olga", role: "owner", passwordHash: await hashPassword("another owner password") });
const otherApp = store.createApp({ ownerId: other.id, slug: "atlas", name: "Atlas" });

let owner = await signInBrowser(server.port, "robin", OWNER_PASSWORD);
const member = await signInBrowser(server.port, "kim", MEMBER_PASSWORD);

type Sent = { cookie?: string; site?: string | null; origin?: string };

/** A page load. `site` is the Sec-Fetch-Site a browser sends: "none" for a typed address or a bookmark. */
function open(path: string, sent: Sent = {}): Promise<HttpResult> {
    const headers: Record<string, string> = {};
    if (sent.cookie) headers.cookie = sent.cookie;
    if (sent.site !== null) headers["sec-fetch-site"] = sent.site ?? "none";
    return platform(server.port, path, { headers });
}

function post(path: string, fields: Record<string, string>, sent: Sent = {}): Promise<HttpResult> {
    return formPost(server.port, path, fields, { cookie: sent.cookie, origin: sent.origin, site: sent.site ?? undefined });
}

const unescape = (text: string) => text.replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)));

/** The text a person would read on the page: tags dropped, entities decoded. */
const readable = (body: string) => unescape(body.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ");

const POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; require-trusted-types-for 'script'";

/** Every HTML answer of the console carries the strict policy and has no script or style of its own in it. */
function assertPolicy(result: HttpResult, where: string): void {
    assert.equal(result.headers["content-security-policy"], POLICY, where);
    assert.equal(result.headers["referrer-policy"], "same-origin", where);
    assert.equal(result.headers["x-frame-options"], "DENY", where);
    assert.equal(result.headers["cache-control"], "no-store", where);
    assert.match(String(result.headers["content-type"]), /^text\/html/, where);
    assertInert(result.body, where);
}

const TAGS = new Set(["html", "head", "meta", "title", "link", "script", "body", "header", "a", "div", "nav", "main", "p", "h1", "h2", "ul", "ol", "li", "span", "strong", "code", "pre", "dl", "dt", "dd", "table", "thead", "tbody", "tr", "th", "td", "time", "details", "summary", "form", "label", "input", "select", "option", "button"]);

/**
 * What a browser would act on in the page: only the console's own tags, one script and it from /assets,
 * no event handler, no inline style, and no address that is not a path here or an https address.
 */
function assertInert(body: string, where: string): void {
    const tags = [...body.matchAll(/<([a-zA-Z][^\s/>]*)((?:"[^"]*"|[^>"])*)>/g)];
    for (const [whole, name, attributes] of tags) {
        assert.ok(TAGS.has(name.toLowerCase()), `${where}: unexpected <${name}>`);
        for (const [, attribute, value] of attributes.matchAll(/\s([^\s=]+)(?:="([^"]*)")?/g)) {
            assert.doesNotMatch(attribute, /^on|^style$|^srcdoc$|^formaction$/i, `${where}: ${whole.slice(0, 120)}`);
            if (attribute === "href" || attribute === "src" || attribute === "action") {
                assert.match(unescape(value ?? ""), /^(\/(?!\/)|https:\/\/|#main$)/, `${where}: ${attribute} of ${whole.slice(0, 120)}`);
            }
        }
    }
    const scripts = tags.filter(([, name]) => name.toLowerCase() === "script");
    assert.equal(scripts.length, 1, `${where}: one script`);
    assert.match(scripts[0][0], /^<script type="module" src="\/assets\/client\.[0-9a-f]{12}\.js">$/, where);
    assert.ok(body.includes("</script>") && body.split("</script>").length === 2, `${where}: one closing script tag`);
    assert.ok(!/<style/i.test(body), `${where}: no inline style`);
}

const routes = (await consoleModule.setup(server.services)).routes!.console!;
const personalToken = issueCredential(store, { ownerId: server.owner.id, kind: "personal", name: "to be revoked" }).credential;

/** A real address for every console route, and who may use it. */
const cases: { method: "GET" | "POST"; route: string; path: string; access: "owner" | "anyone"; fields?: Record<string, string> }[] = [
    { method: "GET", route: "/", path: "/", access: "owner" },
    { method: "GET", route: "/apps/{id}", path: `/apps/${journal.appId}`, access: "owner" },
    { method: "GET", route: "/apps/{id}/logs", path: `/apps/${journal.appId}/logs`, access: "owner" },
    { method: "GET", route: "/apps/{id}/data", path: `/apps/${journal.appId}/data`, access: "owner" },
    { method: "GET", route: "/apps/{id}/data/{table}", path: `/apps/${journal.appId}/data/entries`, access: "owner" },
    { method: "GET", route: "/apps/{id}/files", path: `/apps/${journal.appId}/files`, access: "owner" },
    { method: "POST", route: "/apps/{id}/archive", path: `/apps/${journal.appId}/archive`, access: "owner" },
    { method: "POST", route: "/apps/{id}/restore", path: `/apps/${journal.appId}/restore`, access: "owner" },
    { method: "POST", route: "/apps/{id}/terminate", path: `/apps/${journal.appId}/terminate`, access: "owner", fields: { confirm: store.getApp(journal.appId)!.slug } },
    { method: "GET", route: "/access", path: "/access", access: "owner" },
    { method: "POST", route: "/access/tokens", path: "/access/tokens", access: "owner", fields: { name: "refused", app: "personal" } },
    { method: "GET", route: "/access/tokens/new", path: "/access/tokens/new", access: "owner" },
    { method: "POST", route: "/access/tokens/{id}/revoke", path: `/access/tokens/${personalToken.id}/revoke`, access: "owner" },
    { method: "GET", route: "/people", path: "/people", access: "owner" },
    { method: "POST", route: "/people", path: "/people", access: "owner", fields: { login: "refused", password: "a password long enough" } },
    { method: "POST", route: "/people/{id}/password", path: `/people/${server.member.id}/password`, access: "owner", fields: { password: "a password long enough" } },
    { method: "GET", route: "/account", path: "/account", access: "anyone" },
    { method: "POST", route: "/account/password", path: "/account/password", access: "anyone", fields: { current: MEMBER_PASSWORD, password: "a password long enough" } },
    { method: "POST", route: "/account/sign-out", path: "/account/sign-out", access: "anyone" }
];

/** What must not move when a request is refused. */
function state(): string {
    return JSON.stringify({
        apps: store.listApps().map((app) => [app.id, app.status]),
        credentials: store.listCredentials().map((credential) => [credential.id, credential.revokedAt]),
        accounts: identity.listAccounts().map((account) => [account.login, identity.getPasswordHash(account.id)]),
        ownerSession: identity.listAccounts().length > 0 && platformSession(owner),
        memberSession: platformSession(member)
    });
}

function platformSession(cookie: string): boolean {
    return identity.findBrowserSession(hashOf(cookie), Date.now()) !== null;
}

const { hashSecret: hashOf0 } = await import("../../dist/platform/credentials.js");
function hashOf(cookie: string): string {
    return hashOf0(cookie.split("=")[1]);
}

test("the list of cases names every route the console registers", () => {
    const registered = routes.map((route) => `${route.method} ${route.path}`).filter((route) => route !== "GET /assets/{file}").sort();
    assert.deepEqual(cases.map((entry) => `${entry.method} ${entry.route}`).sort(), registered);
});

test("signed out, every page leads to the sign-in page and back, and every action is refused", async () => {
    const before = state();
    for (const entry of cases) {
        const where = `${entry.method} ${entry.path}`;
        if (entry.method === "GET") {
            const result = await open(entry.path);
            assert.equal(result.status, 303, where);
            assert.equal(result.headers.location, `/sign-in?${new URLSearchParams({ return: entry.path })}`, where);
            assert.equal(result.body, "", where);
        }
        else {
            const result = await post(entry.path, entry.fields ?? {});
            assert.equal(result.status, 401, where);
            assertPolicy(result, where);
            assert.match(readable(result.body), /Your sign-in ended/, where);
        }
    }
    assert.equal(state(), before);
});

test("a member is refused everything that is the owner's, and reaches their own account", async () => {
    const before = state();
    for (const entry of cases.filter((candidate) => candidate.access === "owner")) {
        const where = `${entry.method} ${entry.path}`;
        const result = entry.method === "GET" ? await open(entry.path, { cookie: member, site: "same-origin" }) : await post(entry.path, entry.fields ?? {}, { cookie: member });
        if (entry.route === "/") {
            assert.equal(result.status, 303, where);
            assert.equal(result.headers.location, "/account", where);
            continue;
        }
        assert.equal(result.status, 403, where);
        assertPolicy(result, where);
        const text = readable(result.body);
        assert.match(text, /This page is for the owner/, where);
        for (const secret of ["Journal", "Atlas", "to be revoked", "robin", "olga", "Apps", "Access", "People"]) {
            assert.ok(!text.includes(secret), `${where}: a member sees ${secret}`);
        }
    }
    assert.equal(state(), before);
    const own = await open("/account", { cookie: member });
    assert.equal(own.status, 200);
    assertPolicy(own, "/account");
    assert.match(readable(own.body), /You are a member of this server/);
    assert.ok(!/href="\/(access|people|apps)/.test(own.body), "a member's page links to no owner page");
});

test("a request another site caused is refused on every route, and changes nothing", async () => {
    const before = state();
    const sibling = new URL(journal.url).origin;
    for (const entry of cases) {
        const where = `${entry.method} ${entry.path}`;
        const cookie = entry.access === "anyone" ? member : owner;
        const attempts: Sent[] = entry.method === "GET"
            ? [{ cookie, site: "cross-site" }, { cookie, site: "same-site" }, { cookie, site: null }]
            : [{ cookie, site: "same-site", origin: sibling }, { cookie, site: "cross-site", origin: "https://elsewhere.test" }, { cookie, site: "same-origin", origin: sibling }, { cookie, site: "none", origin: PLATFORM }];
        for (const sent of attempts) {
            const result = entry.method === "GET" ? await open(entry.path, sent) : await post(entry.path, entry.fields ?? {}, sent);
            assert.equal(result.status, 403, `${where} ${JSON.stringify(sent.site)}`);
            assertPolicy(result, where);
            const text = readable(result.body);
            assert.match(text, entry.method === "GET" ? /Opened from another site/ : /Request refused/, where);
            assert.ok(!text.includes("Journal") && !text.includes("robin") && !text.includes("kim"), `${where}: the refusal shows nothing of the page`);
        }
    }
    assert.equal(state(), before);
});

test("the owner gets every page, each under the content security policy", async () => {
    for (const entry of cases.filter((candidate) => candidate.method === "GET")) {
        for (const site of ["none", "same-origin"]) {
            const result = await open(entry.path, { cookie: owner, site });
            assert.equal(result.status, 200, `${entry.path} ${site}`);
            assertPolicy(result, entry.path);
        }
    }
});

test("the stylesheet, script, fonts and icon come from this server and from nowhere else", async () => {
    const page = await open("/", { cookie: owner });
    const linked = [...page.body.matchAll(/(?:href|src)="(\/assets\/[^"]+)"/g)].map((match) => match[1]);
    assert.equal(linked.length, 3);
    assert.ok(!/https?:\/\/(?!nook\.example\.test|[a-z0-9-]+-nook\.example\.test)/.test(page.body), "the page names no other host");
    let css = "";
    for (const path of linked) {
        const asset = await platform(server.port, path);
        assert.equal(asset.status, 200, path);
        assert.equal(asset.headers["cache-control"], "public, max-age=31536000, immutable", path);
        assert.equal(asset.headers["x-content-type-options"], "nosniff", path);
        if (path.endsWith(".css")) css = asset.body;
    }
    const fonts = [...css.matchAll(/url\(([^)]+)\)/g)].map((match) => match[1]);
    assert.equal(fonts.length, 2);
    for (const font of fonts) {
        assert.match(font, /^[a-z-]+\.[0-9a-f]{12}\.woff2$/);
        const asset = await platform(server.port, `/assets/${font}`);
        assert.equal(asset.status, 200, font);
        assert.equal(asset.headers["content-type"], "font/woff2");
    }
    assert.ok(!/@import|https?:/.test(css), "the stylesheet loads nothing from elsewhere");
    assert.equal((await platform(server.port, "/assets/console.css")).status, 404);
    assert.equal((await platform(server.port, "/assets/..%2Findex.js")).status, 404);
});

const MARKUP = `<img src=x onerror=alert(1)>`;
const SCRIPT = `</p><script>alert("planted")</script>`;
const BREAKOUT = `"><svg/onload=alert(1)> ' onmouseover='alert(1)`;
const ADDRESS = "javascript:alert(document.cookie)";
const LONG = `long-start ${"A".repeat(200_000)} long-end`;
// As long as a value an app can take in one message.
const LONG_ROW = `long-start ${"A".repeat(20_000)} long-end`;
const HOSTILE = [MARKUP, SCRIPT, BREAKOUT, ADDRESS];

test("hostile text in an app name, a log line, a row, a file and an account comes out as inert text", async () => {
    for (const text of [...HOSTILE, LONG_ROW]) {
        const frame = await mutate(journalSocket, Math.floor(Math.random() * 1e9), "write", text);
        assert.equal(frame.op, "mutation.result", JSON.stringify(frame).slice(0, 300));
    }
    // Names are cut at 120 characters, so the first three fit and the fourth is cut short.
    const everything = [ADDRESS, MARKUP, SCRIPT, BREAKOUT].join(" ");
    store.updateApp(journal.appId, { name: `${everything} ${LONG}` });
    store.setAppServerEnv(journal.appId, { [`${MARKUP}${SCRIPT}`]: "the-environment-value", PLAIN_NAME: "another-environment-value" });
    identity.createAccount({ login: "mallory", role: "member", displayName: `${everything} ${LONG}`, email: `${SCRIPT}${BREAKOUT}@example.test` });
    const files = new DiskStorageProvider(server.services.paths.files);
    await files.put(appStorageObjectKey(server.owner.id, journal.appId, "public", "a".repeat(32)), new TextEncoder().encode("planted"), {
        contentType: `${MARKUP}${SCRIPT}`,
        metadata: { "created-at": `${ADDRESS}${SCRIPT}`, "uploader-email": `${BREAKOUT}${SCRIPT}`, "uploader-id": MARKUP }
    });
    await files.put(appStorageObjectKey(server.owner.id, journal.appId, "private", "b".repeat(32)), new TextEncoder().encode("planted"), {
        contentType: "text/plain",
        metadata: { "created-at": new Date().toISOString(), "uploader-email": "", "uploader-id": LONG }
    });
    const { shown: created } = await makeToken({ name: `${MARKUP} ${ADDRESS}`.slice(0, 64), app: journal.appId });
    assert.equal(created.status, 200, created.body.slice(0, 300));

    try {
        const pages: [string, string[]][] = [
            ["/", [MARKUP, SCRIPT, ADDRESS]],
            [`/apps/${journal.appId}`, [MARKUP, SCRIPT, ADDRESS]],
            [`/apps/${journal.appId}/logs`, [MARKUP, SCRIPT, BREAKOUT, ADDRESS, "long-start"]],
            [`/apps/${journal.appId}/data`, [MARKUP]],
            [`/apps/${journal.appId}/data/entries`, [MARKUP, SCRIPT, BREAKOUT, ADDRESS, "long-start"]],
            [`/apps/${journal.appId}/files`, [MARKUP, SCRIPT, BREAKOUT, ADDRESS, "long-start"]],
            ["/access", [MARKUP, ADDRESS]],
            ["/people", [MARKUP, SCRIPT, BREAKOUT, ADDRESS]]
        ];
        for (const [path, planted] of pages) {
            const result = await open(path, { cookie: owner });
            assert.equal(result.status, 200, path);
            assertPolicy(result, path);
            const text = readable(result.body);
            for (const value of planted) {
                assert.ok(text.includes(value), `${path}: ${value.slice(0, 40)} is shown as text`);
            }
            assert.ok(!result.body.includes("<img") && !result.body.includes("<svg") && !result.body.includes("onerror=alert(1)>"), path);
            assert.ok(!text.includes("long-end"), `${path}: the long value is cut`);
            assert.ok(result.body.length < 150_000, `${path}: ${result.body.length} bytes`);
            assert.ok(!result.body.includes("the-environment-value") && !result.body.includes("another-environment-value"), `${path}: an environment value is shown`);
        }
        assertPolicy(created, "token made");
        assert.ok(readable(created.body).includes(MARKUP));

        const overview = readable((await open(`/apps/${journal.appId}`, { cookie: owner })).body);
        assert.ok(overview.includes("PLAIN_NAME"), "environment names are listed");
        assert.match(readable((await open(`/apps/${journal.appId}/logs`, { cookie: owner })).body), /characters in all/);
    }
    finally {
        store.updateApp(journal.appId, { name: "Journal" });
    }
});

test("the apps list tells which app is up, which is not serving, and whose it is", async () => {
    const text = readable((await open("/", { cookie: owner })).body);
    assert.match(text, /1 up, 1 not serving/);
    assert.ok(text.includes("Journal") && text.includes("Notes"));
    assert.ok(!text.includes("Atlas"), "another owner's app is not listed");
    const body = (await open("/", { cookie: owner })).body;
    assert.ok(body.includes(`<a href="${journal.url}" rel="noopener noreferrer">${new URL(journal.url).host}</a>`));
    assert.match(text, /Journal .* Up Deployed (just now|\d+ minutes? ago)/);
    assert.match(text, /Notes .* Not serving Not deployed yet/);
    assert.ok(!text.includes("Changed"));
    const journalOverview = readable((await open(`/apps/${journal.appId}`, { cookie: owner })).body);
    assert.match(journalOverview, /Deployed (just now|\d+ minutes? ago) Created /);
    const notes = readable((await open(`/apps/${server.app.id}`, { cookie: owner })).body);
    assert.match(notes, /The first deploy of this app did not finish/);
    assert.match(readable((await open(`/apps/${server.app.id}/data`, { cookie: owner })).body), /not running, so its tables cannot be read/);
    assert.match(readable((await open(`/apps/${server.app.id}/logs`, { cookie: owner })).body), /Nothing logged/);
    assert.match(readable((await open(`/apps/${server.app.id}/files`, { cookie: owner })).body), /No files/);
});

test("a mistyped address gets a page in a browser, and the API keeps its JSON 404", async () => {
    const html = { accept: "text/html,application/xhtml+xml,*/*;q=0.8" };
    for (const path of ["/apps-typo", "/access/nothing/here", "/v1/nothing"]) {
        const page = await platform(server.port, path, { headers: { ...html, cookie: owner } });
        assert.equal(page.status, 404, path);
        assertPolicy(page, path);
        assert.match(readable(page.body), /No page here .* Go to the console/);
    }
    for (const [path, options] of [["/apps-typo", {}], ["/v1/nothing", { headers: { accept: "application/json" } }], ["/apps-typo", { method: "POST", headers: html }]] as const) {
        const answer = await platform(server.port, path, options);
        assert.equal(answer.status, 404, path);
        assert.deepEqual(JSON.parse(answer.body), { error: "Not found." });
    }
});

test("another owner's app does not exist for this owner: no page, no archive, no token", async () => {
    const before = state();
    for (const path of ["", "/logs", "/data", "/data/entries", "/files"]) {
        const result = await open(`/apps/${otherApp.id}${path}`, { cookie: owner });
        assert.equal(result.status, 404, path);
        assertPolicy(result, path);
        assert.ok(!readable(result.body).includes("Atlas"));
    }
    assert.equal((await open("/apps/app_does_not_exist", { cookie: owner })).status, 404);
    assert.equal((await post(`/apps/${otherApp.id}/archive`, {}, { cookie: owner })).status, 404);
    assert.equal((await post("/access/tokens", { name: "theirs", app: otherApp.id }, { cookie: owner })).status, 404);
    const theirToken = issueCredential(store, { ownerId: other.id, kind: "personal", name: "olga's" }).credential;
    assert.equal((await post(`/access/tokens/${theirToken.id}/revoke`, {}, { cookie: owner })).status, 404);
    assert.equal(state().replace(`["${theirToken.id}",null],`, "").replace(`,["${theirToken.id}",null]`, ""), before);
    assert.ok(!readable((await open("/access", { cookie: owner })).body).includes("olga's"));
});

test("rows come a page at a time, and a link into a table that changed says so", async () => {
    for (let index = 0; index < 30; index += 1) {
        await mutate(journalSocket, 10_000 + index, "write", `entry number ${index}`);
    }
    const base = `/apps/${journal.appId}/data`;
    assert.match(readable((await open(base, { cookie: owner })).body), /entries 35 rows/);
    const first = await open(`${base}/entries`, { cookie: owner });
    assert.equal(first.body.split("<tr>").length - 2, 25);
    assert.match(readable(first.body), /The first page, 25 rows, newest first/);
    assert.ok(readable(first.body).indexOf("entry number 29") < readable(first.body).indexOf("entry number 28"), "the newest row comes first");
    const next = unescape(/href="([^"]+)">Next page/.exec(first.body)![1]);
    assert.ok(next.startsWith(`${base}/entries?after=`));
    const second = await open(next, { cookie: owner, site: "same-origin" });
    assert.equal(second.status, 200);
    assert.equal(second.body.split("<tr>").length - 2, 10);
    assert.ok(readable(second.body).includes("entry number 0") && !readable(second.body).includes("entry number 29") && !second.body.includes("Next page"));

    const oldest = unescape(/href="([^"]+)">Show oldest first/.exec(first.body)![1]);
    assert.equal(oldest, `${base}/entries?order=oldest`);
    const oldestFirst = await open(oldest, { cookie: owner, site: "same-origin" });
    assert.match(readable(oldestFirst.body), /The first page, 25 rows, oldest first/);
    assert.ok(readable(oldestFirst.body).includes("entry number 0") && !readable(oldestFirst.body).includes("entry number 29"));
    const oldestNext = unescape(/href="([^"]+)">Next page/.exec(oldestFirst.body)![1]);
    assert.ok(oldestNext.startsWith(`${base}/entries?order=oldest&after=`));
    assert.ok(readable((await open(oldestNext, { cookie: owner, site: "same-origin" })).body).includes("entry number 29"));
    // A cursor made for one order does not lead anywhere in the other.
    assert.match(readable((await open(next.replace("?after=", "?order=oldest&after="), { cookie: owner, site: "same-origin" })).body), /no longer leads to a page/);
    assert.match(readable((await open(`${base}/entries?after=not-a-cursor`, { cookie: owner })).body), /no longer leads to a page/);
    assert.match(readable((await open(`${base}/nothing`, { cookie: owner })).body), /no table named nothing/);
});

/** Makes a token the way a browser does: the form post, then the page it is sent to. */
async function makeToken(fields: Record<string, string>): Promise<{ posted: HttpResult; shown: HttpResult; handoff: string }> {
    const posted = await post("/access/tokens", fields, { cookie: owner });
    const handoff = ([] as string[]).concat(posted.headers["set-cookie"] ?? []).find((value) => value.startsWith("__Host-nook_new_token="))?.split(";")[0] ?? "";
    const shown = await open(String(posted.headers.location), { cookie: `${owner}; ${handoff}`, site: "same-origin" });
    return { posted, shown, handoff };
}

test("the token form requires one explicit scope before it saves a credential", async () => {
    const page = await open("/access", { cookie: owner });
    assert.match(page.body, /<select name="app" required>\s*<option value="" selected disabled>/);
    assert.match(page.body, /<option value="personal">All my apps<\/option>/);
    const count = store.listCredentials(server.owner.id).length;
    for (const fields of ["name=test", "name=test&app=", "name=test&apps=personal", "name=test&app=personal&apps=notes", `name=test&app=personal&app=${journal.appId}`, "name=test&name=second&app=personal"]) {
        const refused = await formPost(server.port, "/access/tokens", new URLSearchParams(fields), { cookie: owner });
        assert.equal(refused.status, 400, fields);
    }
    assert.equal(store.listCredentials(server.owner.id).length, count);
});

test("a new token is shown once, works, is listed without its value, and stops working when revoked", async () => {
    const { posted, shown: created, handoff } = await makeToken({ name: "laptop agent", app: "personal" });
    assert.equal(posted.status, 303);
    assert.equal(posted.headers.location, "/access/tokens/new", "the token is never in an address");
    assert.match(String(posted.headers["set-cookie"]), /^__Host-nook_new_token=[A-Za-z0-9_-]+; Path=\/; Secure; SameSite=Strict; HttpOnly; Max-Age=60$/);
    assert.doesNotMatch(String(posted.headers["set-cookie"]), /nook_personal_/);
    assert.equal(created.status, 200);
    assertPolicy(created, "the new token page");
    const token = /nook_personal_[A-Za-z0-9_-]{43}/.exec(created.body)![0];
    // Reloading neither posts the form again nor shows the token a second time.
    const reloaded = await open("/access/tokens/new", { cookie: `${owner}; ${handoff}`, site: "same-origin" });
    assert.equal(reloaded.status, 200);
    assert.match(readable(reloaded.body), /The token was shown already/);
    assert.ok(!reloaded.body.includes(token));
    assert.equal(store.listCredentials(server.owner.id).filter((credential) => credential.name === "laptop agent").length, 1);
    assert.ok(created.body.includes(`export NOOK_API=${PLATFORM}\nexport NOOK_TOKEN=${token}`));
    const me = () => platform(server.port, "/v1/me", { headers: { authorization: `Bearer ${token}` } });
    assert.equal((await me()).status, 200);

    const listed = await open("/access", { cookie: owner });
    assert.ok(readable(listed.body).includes("laptop agent"));
    assert.ok(!listed.body.includes("nook_personal_") && !listed.body.includes("nook_app_"), "no token value is listed");
    assert.ok(readable(listed.body).includes(`nook auth login --api ${PLATFORM}`));
    assert.ok(!server.logs.some((line) => JSON.stringify(line).includes(token)), "the token is not logged");

    const id = store.listCredentials(server.owner.id).find((credential) => credential.name === "laptop agent")!.id;
    const revoked = await post(`/access/tokens/${id}/revoke`, {}, { cookie: owner });
    assert.equal(revoked.status, 303);
    assert.equal(revoked.headers.location, "/access?done=revoked");
    assert.equal((await me()).status, 401);
    assert.ok(!readable((await open("/access?done=revoked", { cookie: owner, site: "same-origin" })).body).includes("laptop agent"));

    const { shown: scoped } = await makeToken({ name: "journal only", app: journal.appId });
    assert.match(scoped.body, /nook_app_[A-Za-z0-9_-]{43}/);
    assert.match(readable(scoped.body), /Only for Journal/);
    assert.equal((await post("/access/tokens", { name: "", app: "personal" }, { cookie: owner })).status, 400);
});

test("a HEAD request to the new token page neither shows the token nor uses it up", async () => {
    const posted = await post("/access/tokens", { name: "checked first", app: "personal" }, { cookie: owner });
    const handoff = ([] as string[]).concat(posted.headers["set-cookie"] ?? []).find((value) => value.startsWith("__Host-nook_new_token="))!.split(";")[0];
    const head = await platform(server.port, "/access/tokens/new", { method: "HEAD", headers: { cookie: `${owner}; ${handoff}`, "sec-fetch-site": "same-origin" } });
    assert.equal(head.status, 200);
    assert.equal(head.body, "");
    assert.equal(head.headers["set-cookie"], undefined, "the cookie that leads to the token stays");
    const shown = await open("/access/tokens/new", { cookie: `${owner}; ${handoff}`, site: "same-origin" });
    assert.match(shown.body, /nook_personal_[A-Za-z0-9_-]{43}/);
});

test("archive stops the app and restore brings it back, with its rows", async () => {
    const app = new Browser(server.port, journal.url);
    assert.equal((await app.open()).status, 200);
    const live = await app.connect();
    const archived = await post(`/apps/${journal.appId}/archive`, {}, { cookie: owner });
    assert.equal(archived.status, 303);
    await Promise.race([live.closed, new Promise((_, reject) => setTimeout(() => reject(new Error("An open page of the archived app kept its socket.")), 5000).unref())]);
    assert.equal(store.getApp(journal.appId)!.status, "archived");
    assert.equal((await app.open()).status, 503);
    const text = readable((await open(String(archived.headers.location), { cookie: owner, site: "same-origin" })).body);
    assert.match(text, /Archived\. The app answers nobody until you restore it/);
    assert.match(readable((await open(`/apps/${journal.appId}/data`, { cookie: owner })).body), /This app is archived/);
    assert.match(readable((await open("/", { cookie: owner })).body), /1 not serving, 1 archived/);

    assert.equal((await post(`/apps/${journal.appId}/restore`, {}, { cookie: owner })).status, 303);
    assert.equal(store.getApp(journal.appId)!.status, "active");
    assert.equal((await app.open()).status, 200);
    assert.match(readable((await open(`/apps/${journal.appId}/data`, { cookie: owner })).body), /entries 35 rows/);
});

test("terminate needs the app's name typed exactly, then ends the app for good and revokes its tokens", async () => {
    const doomed = store.createApp({ ownerId: server.owner.id, slug: "scratch", name: "Scratch pad" });
    const appToken = issueCredential(store, { ownerId: server.owner.id, kind: "app", name: "scratch only", appId: doomed.id });
    const me = (token: string) => platform(server.port, "/v1/me", { headers: { authorization: `Bearer ${token}` } });
    assert.equal((await me(appToken.token)).status, 200);
    const overview = readable((await open(`/apps/${doomed.id}`, { cookie: owner })).body);
    assert.match(overview, /Terminate this app Scratch pad stops for good.* Type scratch to confirm Terminate Scratch pad/);
    for (const confirm of ["", "Scratch pad", "scratc", " scratchy"]) {
        const refused = await post(`/apps/${doomed.id}/terminate`, { confirm }, { cookie: owner });
        assert.equal(refused.status, 400, confirm);
        assert.match(readable(refused.body), /type scratch exactly\. Nothing was changed/);
        assert.equal(store.getApp(doomed.id)!.status, "active");
    }
    const done = await post(`/apps/${doomed.id}/terminate`, { confirm: " scratch " }, { cookie: owner });
    assert.equal(done.status, 303);
    assert.equal(done.headers.location, `/apps/${doomed.id}?done=terminated`);
    assert.equal(store.getApp(doomed.id)!.status, "terminated");
    assert.notEqual(store.listCredentials(server.owner.id).find((credential) => credential.id === appToken.credential.id)!.revokedAt, null, "terminating from the console revokes the app's tokens, as the API does");
    assert.equal((await me(appToken.token)).status, 401);
    assert.equal((await me(ownerToken)).status, 200, "a token for all apps stays");
    assert.equal((await http(server.port, "scratch-nook.example.test", "/")).status, 410);
    const after = readable((await open(String(done.headers.location), { cookie: owner, site: "same-origin" })).body);
    assert.match(after, /Terminated\. The app serves nothing from now on and cannot be restored/);
    assert.ok(!after.includes("Terminate this app") && !after.includes("Archive this app"));
    assert.equal((await post(`/apps/${doomed.id}/terminate`, { confirm: "scratch" }, { cookie: owner })).status, 409);
});

test("the owner adds a member and resets a member's password; an owner's password is not reset from here", async () => {
    const refused = await post("/people", { login: "Bad Login!", password: "a password long enough" }, { cookie: owner });
    assert.equal(refused.status, 400);
    assert.equal((await post("/people", { login: "sam", password: "short" }, { cookie: owner })).status, 400);
    assert.equal((await post("/people", { login: "kim", password: "a password long enough" }, { cookie: owner })).status, 400);
    assert.equal(identity.findAccountByLogin("sam"), null);

    const added = await post("/people", { login: "sam", email: "sam@example.test", password: "sam's first password" }, { cookie: owner });
    assert.equal(added.status, 303);
    assert.equal(identity.findAccountByLogin("sam")!.role, "member");
    const sam = await signInBrowser(server.port, "sam", "sam's first password");
    const people = await open("/people?done=created", { cookie: owner, site: "same-origin" });
    assert.ok(readable(people.body).includes("sam@example.test"));
    assert.ok(!people.body.includes("scrypt$"), "no password hash is shown");

    const samId = identity.findAccountByLogin("sam")!.id;
    const pending = store.createCliSignIn({ userCode: "SAMSAMSA", pollSecretHash: hashSecret("sam's poll secret"), expiresAt: Date.now() + 600_000 });
    assert.equal((await post(`/people/${samId}/password`, { password: "sam's second password" }, { cookie: owner })).status, 303);
    assert.equal(store.approveCliSignIn(pending.id, server.owner.id, Date.now()), false, "a reset ends pending CLI sign-ins, as the admin command does");
    assert.equal((await open("/account", { cookie: sam })).status, 303, "the member is signed out");
    await assert.rejects(signInBrowser(server.port, "sam", "sam's first password"));
    await signInBrowser(server.port, "sam", "sam's second password");

    const otherHash = identity.getPasswordHash(other.id);
    assert.equal((await post(`/people/${other.id}/password`, { password: "taken over by robin" }, { cookie: owner })).status, 403);
    assert.equal((await post(`/people/${server.owner.id}/password`, { password: "without the current one" }, { cookie: owner })).status, 403);
    assert.equal(identity.getPasswordHash(other.id), otherHash);
});

test("anyone changes their own password with the current one, and signs out", async () => {
    const second = await signInBrowser(server.port, "kim", MEMBER_PASSWORD);
    const wrong = await post("/account/password", { current: "not the password", password: "kim's new password" }, { cookie: member });
    assert.equal(wrong.status, 403);
    assert.match(readable(wrong.body), /The current password is wrong/);
    assert.equal((await post("/account/password", { current: MEMBER_PASSWORD, password: "short" }, { cookie: member })).status, 400);

    const changed = await post("/account/password", { current: MEMBER_PASSWORD, password: "kim's new password" }, { cookie: member });
    assert.equal(changed.status, 303);
    assert.equal(changed.headers.location, "/account?done=changed");
    const fresh = sessionCookie(changed);
    assert.equal((await open("/account", { cookie: fresh })).status, 200);
    assert.equal((await open("/account", { cookie: member })).status, 303, "the old session ended");
    assert.equal((await open("/account", { cookie: second })).status, 303, "the other browser was signed out");
    await signInBrowser(server.port, "kim", "kim's new password");

    const out = await post("/account/sign-out", {}, { cookie: fresh });
    assert.equal(out.status, 303);
    assert.equal(out.headers.location, "/sign-in");
    assert.match(String(out.headers["set-cookie"]), /__Host-nook_session=;.*Max-Age=0/);
    assert.equal((await open("/account", { cookie: fresh })).status, 303);
});

test("a password change in the console also ends CLI access, and names the tokens that still work", async () => {
    const now = Date.now();
    const cli = issueCredential(store, { ownerId: other.id, kind: "session", name: "olga's laptop" }).token;
    const kept = issueCredential(store, { ownerId: other.id, kind: "personal", name: "olga's personal token" }).token;
    const pollSecret = "olga's poll secret";
    const approved = store.createCliSignIn({ userCode: "OLGAOLGA", pollSecretHash: hashSecret(pollSecret), expiresAt: now + 600_000 });
    assert.ok(store.approveCliSignIn(approved.id, other.id, now));
    const pending = store.createCliSignIn({ userCode: "PENDPEND", pollSecretHash: hashSecret("pending poll secret"), expiresAt: now + 600_000 });
    const me = (token: string) => platform(server.port, "/v1/me", { headers: { authorization: `Bearer ${token}` } });
    assert.equal((await me(cli)).status, 200);

    const olga = await signInBrowser(server.port, "olga", "another owner password");
    const changed = await post("/account/password", { current: "another owner password", password: "olga's new password" }, { cookie: olga });
    assert.equal(changed.status, 303);
    assert.equal((await me(cli)).status, 401, "the CLI's session token");
    const exchanged = await platform(server.port, `/v1/auth/cli-sessions/${approved.id}/exchange`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pollSecret }) });
    assert.notEqual(exchanged.status, 200, "an approved sign-in the CLI had not collected yet");
    assert.equal(store.approveCliSignIn(pending.id, other.id, Date.now()), false, "a pending sign-in");
    assert.equal((await me(kept)).status, 200, "a personal token stays, as the page says");
    const page = await open("/account?done=changed", { cookie: sessionCookie(changed), site: "same-origin" });
    assert.match(readable(page.body), /olga's personal token/);
    assert.doesNotMatch(readable(page.body), /olga's laptop/);
});

test("signing in at the platform address returns to the page that was asked for", async () => {
    const asked = `/apps/${journal.appId}/logs`;
    const sent = await open(asked);
    const form = await platform(server.port, String(sent.headers.location));
    assert.equal(form.status, 200);
    const posted = await formPost(server.port, "/sign-in", { login: "robin", password: OWNER_PASSWORD, return: unescape(/name="return" value="([^"]*)"/.exec(form.body)![1]) });
    assert.equal(posted.status, 303);
    assert.equal(posted.headers.location, asked);
    owner = sessionCookie(posted);
    assert.equal((await open(asked, { cookie: owner, site: "same-origin" })).status, 200);
});

test("with the sign-in service on another address, the console says it cannot sign anyone in", async () => {
    const config = parseConfig({ NOOK_PUBLIC_URL: PLATFORM, NOOK_SIGN_IN_URL: "https://signin.example.test", NOOK_APP_URL_TEMPLATE: "https://{app}-nook.example.test", NOOK_DATA_DIR: join(makeTempDir(), "data"), NOOK_PORT: "0" });
    const split = await startPlatformServer({ config, env: { NOOK_OWNER_LOGIN: "robin", NOOK_OWNER_PASSWORD: OWNER_PASSWORD }, modules: platformModules, log: createLogger(() => undefined), stopGraceMs: 1000 });
    try {
        const result = await http(split.port, "nook.example.test", "/", { headers: { "sec-fetch-site": "none" } });
        assert.equal(result.status, 503);
        assertPolicy(result, "split origins");
        assert.match(readable(result.body), /start the server without NOOK_SIGN_IN_URL/);
    }
    finally {
        await split.stop();
    }
});
