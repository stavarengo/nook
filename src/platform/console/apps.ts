import { html, type Markup } from "../accounts/html.js";
import type { PlatformServices, Route } from "../module.js";
import type { AppRecord } from "../stores.js";
import { bytes, clip, count, plain, since, stamp } from "./format.js";
import { PageProblem, redirect, type Guard, type Signed } from "./guard.js";

const NAME_CHARS = 120;
const LOG_MESSAGE_CHARS = 2000;
const LOG_DATA_CHARS = 1000;
const VALUE_CHARS = 300;
const COLUMNS = 24;

type Standing = "up" | "failing" | "archived" | "terminated";

const STANDING: Record<Standing, { word: string; niche: string }> = {
    up: { word: "Up", niche: "up" },
    failing: { word: "Not serving", niche: "failing" },
    archived: { word: "Archived", niche: "" },
    terminated: { word: "Terminated", niche: "" }
};

const NOTICES: Record<string, string> = {
    archived: "Archived. The app answers nobody until you restore it; its data and files are kept.",
    restored: "Restored. The app is serving again.",
    terminated: "Terminated. The app serves nothing from now on and cannot be restored."
};

type Tab = "overview" | "logs" | "data" | "files";

const TABS: { tab: Tab; label: string; path: string }[] = [
    { tab: "overview", label: "Overview", path: "" },
    { tab: "logs", label: "Logs", path: "/logs" },
    { tab: "data", label: "Data", path: "/data" },
    { tab: "files", label: "Files", path: "/files" }
];

export function appRoutes(services: PlatformServices, guard: Guard): Route[] {
    const { platform, config, log } = services;
    const template = config.appUrlTemplate;

    async function standing(app: AppRecord): Promise<Standing> {
        if (app.status !== "active") {
            return app.status;
        }
        return await services.appReader.running(app) ? "up" : "failing";
    }

    /** The app's addresses, its own first. Built from the server's settings and the registry, never from anything the app says. */
    function addresses(app: AppRecord): string[] {
        return [app.slug, ...platform.listAppAliases(app.id)].map((slug) => template.originFor(slug));
    }

    const appName = (app: AppRecord) => clip(app.name, NAME_CHARS);
    /** When a deploy last made a version active. */
    const deployed = (app: AppRecord, now: number) => app.deployedAt !== null ? html`Deployed ${since(app.deployedAt, now)}`
        : "Not deployed yet";
    const addressLink = (url: string) => html`<a href="${url}" rel="noopener noreferrer">${new URL(url).host}</a>`;
    const niche = (state: Standing) => html`<span class="niche ${STANDING[state].niche}" aria-hidden="true"></span>`;

    /** Reads one part of a page, so a part that fails is reported in its place while the rest still shows. */
    async function part<T>(signed: Signed, what: string, read: () => Promise<T>): Promise<{ value: T } | { failed: Markup }> {
        try {
            return { value: await read() };
        }
        catch (error) {
            log.error("console could not read an app", { requestId: signed.requestId, what, error });
            return { failed: html`<p class="problem" role="alert">The ${what} could not be read. The server log has the details under request ${signed.requestId}.</p>` };
        }
    }

    function whyNotRunning(app: AppRecord, what: string): Markup {
        if (app.status === "archived") {
            return html`<p class="empty"><strong>This app is archived.</strong> Its ${what} are kept but can be read only while it runs. Restore it on the Overview tab.</p>`;
        }
        if (app.status === "terminated") {
            return html`<p class="empty"><strong>This app was terminated.</strong> Its ${what} can no longer be read here.</p>`;
        }
        return html`<p class="problem" role="alert">This app is not running, so its ${what} cannot be read. ${app.activeVersion === null ? "Its first deploy did not finish." : "Its code failed to load; the server log says why."} Deploy it again with <code>nook deploy</code>.</p>`;
    }

    async function appPage(signed: Signed, app: AppRecord, tab: Tab, title: string, body: Markup): Promise<Response> {
        const state = await standing(app);
        const base = `/apps/${encodeURIComponent(app.id)}`;
        return guard.page({ title: `${title} of ${clip(app.name, 40)}`, place: "apps", account: signed.account, body: html`
<a class="back" href="/">All apps</a>
<div class="title">
<h1>${niche(state)}<span class="clamp">${appName(app)}</span></h1>
<p class="state"><strong class="${state === "failing" ? "failing" : ""}">${STANDING[state].word}</strong></p>
</div>
<nav class="tabs" aria-label="This app">
${TABS.map((entry) => html`<a href="${base}${entry.path}"${entry.tab === tab ? html` aria-current="page"` : ""}>${entry.label}</a>`)}
</nav>
${body}` });
    }

    const list = guard.view("/", "apps", "anyone", async (signed) => {
        // The platform address is where everyone lands; a member's only page is their own.
        if (signed.account.role !== "owner") {
            return redirect("/account");
        }
        const apps = platform.listApps(signed.account.id);
        const states = await Promise.all(apps.map(standing));
        const tally = (state: Standing) => states.filter((entry) => entry === state).length;
        const summary = (["up", "failing", "archived", "terminated"] as const).filter((state) => tally(state) > 0).map((state) => `${tally(state)} ${STANDING[state].word.toLowerCase()}`).join(", ");
        const connect = `nook auth login --api ${config.origins.api}`;
        return guard.page({ title: "Apps", place: "apps", account: signed.account, body: apps.length === 0 ? html`
<h1>Apps</h1>
<p class="empty"><strong>Nothing is deployed yet.</strong> Connect the CLI to this server, then deploy an app from its folder.</p>
<div class="takeaway"><pre id="first-deploy">${connect}
nook deploy</pre><button type="button" data-copy="first-deploy" hidden>Copy</button></div>` : html`
<h1>Apps</h1>
<p class="quiet">${summary}</p>
<ul class="shelf">
${apps.map((app, index) => html`<li>
${niche(states[index])}
<p class="name"><a class="clamp" href="/apps/${encodeURIComponent(app.id)}">${appName(app)}</a></p>
<p class="where">${addressLink(template.originFor(app.slug))}</p>
<p class="state"><strong class="${states[index] === "failing" ? "failing" : ""}">${STANDING[states[index]].word}</strong><span>${deployed(app, signed.now)}</span></p>
</li>`)}
</ul>` });
    });

    const overview = guard.view("/apps/{id}", "apps", "owner", async (signed) => {
        const app = guard.ownedApp(signed.account, signed.params.id);
        const state = await standing(app);
        const names = Object.keys(platform.getAppServerEnv(app.id)).sort();
        const usage = await part(signed, "usage", () => services.appReader.usage(app));
        const notice = NOTICES[signed.url.searchParams.get("done") ?? ""];
        const { limits } = config;
        const base = `/apps/${encodeURIComponent(app.id)}`;
        const explain: Record<Standing, Markup | string> = {
            up: "",
            failing: app.activeVersion === null
                ? html`<p class="problem" role="alert">The first deploy of this app did not finish, so there is nothing to serve. Deploy it again with <code>nook deploy</code>.</p>`
                : html`<p class="problem" role="alert">The code of this version failed to load, so visitors get an error. The Logs tab and the server log say why; deploying again replaces it.</p>`,
            archived: html`<p class="empty"><strong>Archived.</strong> Visitors are told the app is archived. Its data and files are kept.</p>`,
            terminated: html`<p class="empty"><strong>Terminated.</strong> This app serves nothing and cannot be restored.</p>`
        };
        return appPage(signed, app, "overview", "Overview", html`
${notice ? html`<p class="notice" role="status">${notice}</p>` : ""}
${explain[state]}
<dl class="facts">
<dt>${addresses(app).length === 1 ? "Address" : "Addresses"}</dt>
${addresses(app).map((url) => html`<dd class="literal">${addressLink(url)}</dd>`)}
<dt>Version</dt>
<dd class="literal">${app.activeVersion ?? "none yet"}</dd>
<dt>Deployed</dt>
<dd>${app.deployedAt !== null ? since(app.deployedAt, signed.now) : "Not yet"}</dd>
<dd class="quiet small">Created ${since(app.createdAt, signed.now)}. Last changed by a deploy, an archive or a restore ${since(app.updatedAt, signed.now)}.</dd>
<dt>App id</dt>
<dd class="literal">${app.id}</dd>
</dl>

<h2>Server environment</h2>
${names.length === 0
        ? html`<p class="empty">This app has no server environment variables. Put them in <code>.env.nook.server</code> in the app's folder and deploy.</p>`
        : html`<p class="quiet small">Names only. The values stay on the server and are never shown here.</p>
<ul class="names">${names.map((name) => html`<li>${clip(name, NAME_CHARS)}</li>`)}</ul>`}

<h2>Usage</h2>
${"failed" in usage ? usage.failed : html`<dl class="facts">
<dt>Rows</dt>
<dd>${usage.value.state.stateRows.toLocaleString("en")} of ${limits.appRows.toLocaleString("en")}</dd>
<dt>Database</dt>
<dd>${bytes(usage.value.state.stateBytes)} of ${bytes(limits.appBytes)}</dd>
<dt>Today</dt>
${usage.value.today
        ? html`<dd>${count(usage.value.today.requests, "request")}, ${count(usage.value.today.mutations, "write")}</dd><dd class="quiet small">Counted since the app last started, in UTC days.</dd>`
        : html`<dd class="quiet">Not counted while the app is not running.</dd>`}
</dl>`}

${app.status === "active" ? html`<h2>Archive</h2>
<details class="confirm">
<summary>Archive this app</summary>
<div>
<p>Visitors will be told the app is archived, and open pages stop updating. Data and files are kept, and you can restore it here at any time.</p>
<form class="inline" method="post" action="${base}/archive"><button type="submit" class="danger">Archive ${clip(app.name, 40)}</button></form>
</div>
</details>` : ""}
${app.status === "archived" ? html`<h2>Restore</h2>
<p class="quiet">Restoring puts the app back at its address with the data it had.</p>
<form method="post" action="${base}/restore"><button type="submit" class="primary">Restore ${clip(app.name, 40)}</button></form>` : ""}
${app.status !== "terminated" ? html`<h2>Terminate</h2>
<details class="confirm">
<summary>Terminate this app</summary>
<div>
<p>${clip(app.name, 40)} stops for good: visitors are told it is gone, and it can be neither restored nor deployed again. Its data, files and log stay on the server until its operator deletes them with <code>nook admin purge ${app.slug}</code>.</p>
<form method="post" action="${base}/terminate">
<label>Type <span class="literal">${app.slug}</span> to confirm
<input name="confirm" required autocomplete="off" autocapitalize="none" spellcheck="false"></label>
<button type="submit" class="danger">Terminate ${clip(app.name, 40)}</button>
</form>
</div>
</details>` : ""}`);
    });

    const logs = guard.view("/apps/{id}/logs", "apps", "owner", async (signed) => {
        const app = guard.ownedApp(signed.account, signed.params.id);
        const read = await part(signed, "logs", () => services.appReader.logs(app));
        const base = `/apps/${encodeURIComponent(app.id)}`;
        const entries = "value" in read ? [...read.value].reverse() : [];
        return appPage(signed, app, "logs", "Logs", html`
${"failed" in read ? read.failed : entries.length === 0 ? html`<p class="empty"><strong>Nothing logged.</strong> This app has written no log line in the last 30 days. Lines appear here when its code calls ctx.log, or when a request to it goes wrong.</p>` : html`
<p class="quiet small">The newest ${count(entries.length, "line")} of the last 30 days, newest first.</p>
<ol class="log">
${entries.map((entry) => html`<li class="${entry.level === "error" ? "error" : entry.level === "warn" ? "warn" : "info"}">
<p class="when">${stamp(entry.at)}<span class="level">${entry.level === "error" ? "error" : entry.level === "warn" ? "warning" : "info"}</span></p>
<p class="message">${clip(String(entry.message), LOG_MESSAGE_CHARS)}</p>
${entry.data === undefined || entry.data === null || entry.data === "" ? "" : html`<p class="data">${clip(plain(entry.data), LOG_DATA_CHARS)}</p>`}
</li>`)}
</ol>`}
<p class="pager"><a class="button" href="${base}/logs">Refresh</a></p>`);
    });

    const data = guard.view("/apps/{id}/data", "apps", "owner", async (signed) => {
        const app = guard.ownedApp(signed.account, signed.params.id);
        const read = await part(signed, "tables", () => services.appReader.tables(app));
        const base = `/apps/${encodeURIComponent(app.id)}/data`;
        return appPage(signed, app, "data", "Data", "failed" in read ? read.failed
            : read.value === null ? whyNotRunning(app, "tables")
            : read.value.length === 0 ? html`<p class="empty"><strong>No tables.</strong> This app's code declares no schema, so it stores no rows.</p>`
            : html`
<p class="quiet small">Read-only. Change data through the app itself.</p>
<ul class="rows">
${read.value.map((table) => html`<li>
<p class="what literal"><a href="${base}/${encodeURIComponent(table.name)}">${clip(table.name, NAME_CHARS)}</a></p>
<p class="about"><span>${count(table.rows, "row")}</span></p>
</li>`)}
</ul>`);
    });

    const rows = guard.view("/apps/{id}/data/{table}", "apps", "owner", async (signed) => {
        const app = guard.ownedApp(signed.account, signed.params.id);
        const table = signed.params.table;
        const cursor = signed.url.searchParams.get("after");
        const order = signed.url.searchParams.get("order") === "oldest" ? "oldest" : "newest";
        const read = await part(signed, "rows", () => services.appReader.rows(app, table, cursor, order));
        const base = `/apps/${encodeURIComponent(app.id)}/data`;
        const tablePath = `${base}/${encodeURIComponent(table)}`;
        // Newest first needs no parameter, so the plain table address shows it.
        const inOrder = (which: "newest" | "oldest", after?: string) => `${tablePath}${which === "oldest" || after ? `?${new URLSearchParams({ ...(which === "oldest" ? { order: which } : {}), ...(after ? { after } : {}) })}` : ""}`;
        const here = inOrder(order);
        const back = html`<p class="pager"><a class="button" href="${base}">All tables</a></p>`;
        if ("failed" in read) {
            return appPage(signed, app, "data", "Data", html`${read.failed}${back}`);
        }
        const page = read.value;
        if (page.status !== "ok") {
            const problem = page.status === "not-running" ? html`${whyNotRunning(app, "rows")}${back}`
                : page.status === "no-table" ? html`<p class="problem" role="alert">This app has no table named <span class="literal">${clip(table, NAME_CHARS)}</span>. A deploy may have removed it.</p>${back}`
                : html`<p class="problem" role="alert">This link points into an older version of the table, or into another table, so it no longer leads to a page.</p><p class="pager"><a class="button" href="${here}">Start from the first page</a><a class="button" href="${base}">All tables</a></p>`;
            return appPage(signed, app, "data", "Data", problem);
        }
        const columns = [...new Set(page.rows.flatMap((row) => Object.keys(row)))];
        const shown = columns.slice(0, COLUMNS);
        const cell = (value: unknown) => value === undefined || value === null
            ? html`<span class="null">${value === null ? "null" : "not set"}</span>`
            : html`${clip(plain(value), VALUE_CHARS)}`;
        return appPage(signed, app, "data", "Data", html`
<h2 class="literal">${clip(table, NAME_CHARS)}</h2>
${page.rows.length === 0 ? html`<p class="empty"><strong>No rows${cursor ? " on this page" : ""}.</strong> ${cursor ? "The rows after the previous page were deleted." : "The app has written nothing to this table yet."}</p>` : html`
<p class="quiet small">${cursor ? "A later page" : "The first page"}, ${count(page.rows.length, "row")}, ${order} first.${columns.length > shown.length ? ` Showing ${shown.length} of ${columns.length} fields.` : ""} <a href="${inOrder(order === "newest" ? "oldest" : "newest")}">Show ${order === "newest" ? "oldest" : "newest"} first</a></p>
<div class="scroll">
<table class="rows">
<thead><tr>${shown.map((name) => html`<th scope="col">${clip(name, NAME_CHARS)}</th>`)}</tr></thead>
<tbody>
${page.rows.map((row) => html`<tr>${shown.map((name) => html`<td data-label="${clip(name, NAME_CHARS)}">${cell((row as Record<string, unknown>)[name])}</td>`)}</tr>`)}
</tbody>
</table>
</div>`}
<p class="pager">
${page.next ? html`<a class="button" href="${inOrder(order, page.next)}">Next page</a>` : ""}
${cursor ? html`<a class="button" href="${here}">First page</a>` : ""}
<a class="button" href="${base}">All tables</a>
</p>`);
    });

    const files = guard.view("/apps/{id}/files", "apps", "owner", async (signed) => {
        const app = guard.ownedApp(signed.account, signed.params.id);
        const read = await part(signed, "files", () => services.appReader.files(app));
        if ("failed" in read) {
            return appPage(signed, app, "files", "Files", read.failed);
        }
        const listing = read.value;
        return appPage(signed, app, "files", "Files", listing.totalCount === 0
            ? html`<p class="empty"><strong>No files.</strong> Nobody has uploaded a file through this app.</p>`
            : html`
<p class="quiet small">${count(listing.totalCount, "file")}, ${bytes(listing.totalBytes)} in all${listing.truncated ? ", counted up to the first 10,000" : ""}. All your apps together may store ${bytes(config.limits.storageBytesPerOwner)}.${listing.objects.length < listing.totalCount ? ` The newest ${listing.objects.length} are listed.` : ""}</p>
<ul class="rows">
${listing.objects.map((file) => html`<li>
<p class="what literal">${clip(file.key, NAME_CHARS)}</p>
<p class="about"><span>${clip(file.contentType, NAME_CHARS)}</span><span>${bytes(file.size)}</span>${file.createdAt ? html`<span>${stamp(file.createdAt)}</span>` : ""}<span>${file.uploaderEmail || file.uploaderId ? html`from ${clip(file.uploaderEmail ?? file.uploaderId ?? "", NAME_CHARS)}` : "uploader unknown"}</span><span>${file.visibility === "public" ? "public" : "private"}</span></p>
</li>`)}
</ul>`);
    });

    const change = (action: "archive" | "restore") => guard.action(`/apps/{id}/${action}`, "apps", "owner", async (signed) => {
        const app = guard.ownedApp(signed.account, signed.params.id);
        if (app.status === "terminated") {
            throw new PageProblem(409, "Terminated apps stay terminated", "This app was terminated, so it can be neither archived nor restored.");
        }
        await services.setAppStatus(signed.account, app.id, action);
        log.info(`${action}d an app from the console`, { login: signed.account.login, app: app.slug, appId: app.id });
        return redirect(`/apps/${encodeURIComponent(app.id)}?done=${action}d`);
    });

    const terminate = guard.action("/apps/{id}/terminate", "apps", "owner", async (signed, form) => {
        const app = guard.ownedApp(signed.account, signed.params.id);
        if (app.status === "terminated") {
            throw new PageProblem(409, "Already terminated", "This app was terminated already.");
        }
        // Checked here, not only in the page: a button alone confirms nothing.
        if ((form.get("confirm") ?? "").trim() !== app.slug) {
            throw new PageProblem(400, "Not terminated", `To terminate ${clip(app.name, 40)}, type ${app.slug} exactly. Nothing was changed.`);
        }
        await services.setAppStatus(signed.account, app.id, "terminate");
        log.info("terminated an app from the console", { login: signed.account.login, app: app.slug, appId: app.id });
        return redirect(`/apps/${encodeURIComponent(app.id)}?done=terminated`);
    });

    return [list, overview, logs, data, rows, files, change("archive"), change("restore"), terminate];
}
