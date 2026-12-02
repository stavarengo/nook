// The owner's path through the web console, run by `node scripts/proof/run.mjs` at desktop (1440x900) and phone (390x844) size
// against the stack `node scripts/e2e.mjs --keep` leaves running. Each step fails on a console error, a failed request,
// an HTTP error or a missing expectation, and saves a PNG. Besides the flow, a default export may come with `hosts` or `appSlugs`.
import { request } from "node:https";

export const appSlugs = ["todo-alpha", "todo-beta"];

const APP = "todo-alpha";

/** Nothing may stick out sideways: on a phone that is what cut-off content looks like. */
async function expectFits(s) {
    const { content, viewport } = await s.page.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: document.documentElement.clientWidth }));
    if (content > viewport) {
        throw new Error(`The page is ${content}px wide in a ${viewport}px viewport at ${s.page.url()}`);
    }
}

/** What the owner sees first, then the whole page in a viewport tall enough to hold it, so the phone's bottom bar sits where the page ends. */
async function shot(s, name) {
    await expectFits(s);
    await s.screenshot(name);
    const viewport = s.page.viewportSize();
    const height = await s.page.evaluate(() => document.documentElement.scrollHeight);
    if (height > viewport.height) {
        await s.page.setViewportSize({ width: viewport.width, height });
        await s.screenshot(`${name}-whole-page`);
        await s.page.setViewportSize(viewport);
    }
}

/**
 * Asks the app for a WebSocket the way a page on another site would. The app refuses and logs it,
 * which gives the log view a real line that no test wrote into the server.
 */
function strangerSocket(appUrl) {
    return new Promise((resolve, reject) => {
        const req = request(new URL("/__nook/ws", appUrl), {
            headers: { connection: "Upgrade", upgrade: "websocket", origin: "https://elsewhere.example", "sec-websocket-version": "13", "sec-websocket-key": "cHJvb2YtZmxvdy1rZXktMDE=" }
        }, (res) => {
            res.resume();
            resolve(res.statusCode);
        });
        req.on("upgrade", (res, socket) => {
            socket.destroy();
            resolve(res.statusCode);
        });
        req.on("error", reject);
        req.end();
    });
}

/** A request outside the page, as the CLI or an agent would make it. */
async function api(flow, path, token) {
    const response = await fetch(new URL(path, flow.env.baseUrl), { headers: { authorization: `Bearer ${token}` } });
    return response.status;
}

export default async function (flow) {
    const place = (name) => `nav.places a[href="${name}"]`;
    const appUrl = flow.env.appUrl(APP);
    const tokenName = `proof ${flow.viewport.name}`;
    const memberLogin = `proof-${flow.viewport.name}-${Date.now().toString(36)}`;

    await flow.step("sign-in", async (s) => {
        await s.goto("/");
        await s.expectUrl("/sign-in?return=%2F");
        await s.expectText("Sign in to Nook");
        await s.screenshot("signed-out");
        await s.fill('input[name="login"]', flow.env.ownerLogin);
        await s.fill('input[name="password"]', flow.env.ownerPassword);
        await s.click('button[type="submit"]');
        await s.expectUrl(new RegExp(`^${flow.env.baseUrl}/$`));
        await s.expectText("Apps", { selector: "h1" });
        // A font still loading when the next click navigates would count as a failed request.
        await s.page.evaluate(() => document.fonts.ready);
    });

    await flow.step("apps", async (s) => {
        await s.expectText("2 up", { selector: "main" });
        for (const slug of appSlugs) {
            await s.expectVisible(`.shelf a[href="${flow.env.appUrl(slug)}"]`);
        }
        await s.expectVisible(".shelf .niche.up");
        await shot(s, "apps");
    });

    await flow.step("app-overview", async (s) => {
        await s.click(`.shelf li:has(a[href="${appUrl}"]) .name a`);
        await s.expectText("Up", { selector: "main .state" });
        await s.expectText("sha256:", { selector: ".facts" });
        await s.expectText("This app has no server environment variables");
        await s.expectText(/\d+ of [\d,]+/, { selector: ".facts + h2 + p + h2 + .facts, main" });
        await shot(s, "app-overview");
    });

    await flow.step("app-logs", async (s) => {
        const status = await strangerSocket(appUrl);
        if (status !== 403) {
            throw new Error(`The app answered a socket from another site with ${status}, not 403.`);
        }
        await s.click('.tabs a[href$="/logs"]');
        await s.expectText("websocket upgrade failed", { selector: ".log" });
        await s.expectText("warning", { selector: ".log" });
        await shot(s, "app-logs");
    });

    await flow.step("app-data", async (s) => {
        await s.click('.tabs a[href$="/data"]');
        await s.expectText("todos", { selector: ".rows" });
        await s.expectText(/\d+ rows?/, { selector: ".rows" });
        await shot(s, "app-tables");
        await s.click('.rows a[href$="/data/todos"]');
        await s.expectText("e2e-todo-", { selector: ".rows" });
        await s.expectText("oldest first");
        await shot(s, "app-rows");
        await s.click('.tabs a[href$="/files"]');
        await s.expectText("Nobody has uploaded a file through this app");
        await shot(s, "app-files");
    });

    await flow.step("archive-and-restore", async (s) => {
        const other = flow.env.appUrl("todo-beta");
        const answers = async () => (await fetch(other)).status;
        await s.click(place("/"));
        await s.click(`.shelf li:has(a[href="${other}"]) .name a`);
        await s.click("details.confirm summary");
        await shot(s, "archive-asked");
        await s.click('form[action$="/archive"] button');
        await s.expectText("Archived. The app answers nobody until you restore it", { selector: ".notice" });
        if (await answers() !== 503) {
            throw new Error("The archived app still answers.");
        }
        await shot(s, "archived");
        await s.click(place("/"));
        await s.expectText("1 up, 1 archived", { selector: "main" });
        await shot(s, "apps-with-one-archived");
        await s.click(`.shelf li:has(a[href="${other}"]) .name a`);
        await s.click('form[action$="/restore"] button');
        await s.expectText("Restored. The app is serving again", { selector: ".notice" });
        if (await answers() !== 200) {
            throw new Error("The restored app does not answer.");
        }
    });

    await flow.step("token", async (s) => {
        await s.click(place("/access"));
        await s.expectText(`nook auth login --api ${flow.env.baseUrl}`, { selector: "#connect" });
        await shot(s, "access");
        await s.fill('input[name="name"]', tokenName);
        await s.page.locator('select[name="app"]').selectOption("personal");
        await s.click('form[action="/access/tokens"] button[type="submit"]');
        await s.expectText("Token made", { selector: "h1" });
        const token = (await s.page.locator("#token").innerText()).trim();
        if (!/^nook_personal_[A-Za-z0-9_-]{43}$/.test(token)) {
            throw new Error(`The page shows no personal token: ${JSON.stringify(token.slice(0, 20))}`);
        }
        await s.page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: flow.env.baseUrl });
        await s.click('button[data-copy="token"]');
        await s.expectText("Copied", { selector: 'button[data-copy="token"]' });
        const copied = await s.page.evaluate(() => navigator.clipboard.readText());
        if (copied !== token) {
            throw new Error("The Copy button did not put the token on the clipboard.");
        }
        await shot(s, "token-made");
        if (await api(flow, "/v1/me", token) !== 200) {
            throw new Error("The new token was refused by the API.");
        }

        await s.click('a[href="/access"].button');
        await s.expectText(tokenName, { selector: ".rows" });
        if ((await s.page.content()).includes(token)) {
            throw new Error("The token value is shown again after its one time.");
        }
        const row = s.page.locator(".rows > li", { hasText: tokenName });
        await row.locator("summary").click();
        await shot(s, "token-revoke");
        await row.locator('button[type="submit"]').click();
        await s.expectText("Token revoked", { selector: ".notice" });
        if (await api(flow, "/v1/me", token) !== 401) {
            throw new Error("The revoked token still works.");
        }
    });

    await flow.step("people", async (s) => {
        await s.click(place("/people"));
        await s.expectText(flow.env.ownerLogin, { selector: ".rows" });
        await s.expectText("(you)", { selector: ".rows" });
        await s.fill('form[action="/people"] input[name="login"]', memberLogin);
        await s.fill('form[action="/people"] input[name="password"]', `proof ${memberLogin} password`);
        await shot(s, "people");
        await s.click('form[action="/people"] button[type="submit"]');
        await s.expectText("Member added", { selector: ".notice" });
        await s.expectText(memberLogin, { selector: ".rows" });
        await shot(s, "member-added");
    });

    await flow.step("sign-out", async (s) => {
        await s.click(place("/account"));
        await s.expectText("You are an owner of this server");
        await shot(s, "account");
        await s.click('form[action="/account/sign-out"] button');
        await s.expectUrl("/sign-in");
        await s.goto("/");
        await s.expectUrl("/sign-in?return=%2F");
        await s.expectText("Sign in to Nook");
    });
}
