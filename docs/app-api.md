# App API reference

What a Nook app is made of, the server API in `nook/server`, the browser API in `nook/client`, and the limits that apply to both. [Your first app](first-app.md) walks through the starter. The starter's `AGENTS.md` has the same rules in short form for coding agents.

## App shape

An app is one directory:

```text
server/index.ts     default-exports app({...}) from "nook/server"
client/index.tsx    exports the App component
shared/             plain TypeScript that both sides import
.env.nook.server    the server environment; never committed
nook.json           the app id, written by nook deploy; commit it
favicon.svg         or favicon.ico, optional
```

- Server code imports only `nook/server` and relative files.
- Client code imports only `nook/client`, `preact`, `preact/hooks`, `preact/jsx-runtime`, `preact/jsx-dev-runtime` and relative files.
- There are no other npm packages and no Node.js built-ins in app code. A build that imports one fails with a message that names the file.
- Style with Tailwind classes in JSX. Nook compiles the CSS from the classes it finds. Write complete class names, because a class built from pieces at run time is not found. Use inline styles for values computed at run time.
- The only static file is the favicon: `favicon.svg`, `favicon.ico`, or the `favicon` option of `app()`. Store other files with [file storage](#file-storage).

## Define the app

```ts
import { app, mutation, query, string, table, userId } from "nook/server";

export default app({
	name: "Notes",
	schema: {
		notes: table({ body: string(), ownerId: userId() }).index("by_owner", ["ownerId"])
	},
	queries: {
		myNotes: query(async (ctx) => {
			const { userId } = ctx.auth.requireIdentity();
			return ctx.db.notes.withIndex("by_owner", (q) => q.eq("ownerId", userId)).order("desc").collect();
		})
	},
	mutations: {
		addNote: mutation(async (ctx, body: string) => {
			const { userId } = ctx.auth.requireIdentity();
			await ctx.db.notes.insert({ body, ownerId: userId });
		})
	}
});
```

`app()` takes these options, and a build fails on any other:

| Option | What it is |
|---|---|
| `name` | The app's name. Its first deploy turns it into the `{app}` part of the address. |
| `favicon` | A path to an `.svg` or `.ico` file in the app. |
| `auth` | `{ requireSignIn, onGuestUpgrade }`. See [Sign-in](#sign-in). |
| `schema` | The tables. |
| `queries` | Functions that read. Clients subscribe to them and get new results when the data changes. |
| `mutations` | Functions that read and write, each in one transaction. |
| `actions` | Functions that read, for work that is not a live query. |
| `endpoints` | HTTP routes for webhooks and other callers that are not the app's page. |

Every function gets `ctx` with `ctx.auth`, `ctx.db`, `ctx.env` and `ctx.log`. Arguments and results are JSON values.

## Tables

`table({...})` takes the fields. Each field is one of:

| Field | Value |
|---|---|
| `string()` | A string. |
| `number()` | A number. Store times as epoch milliseconds. |
| `boolean()` | `true` or `false`. |
| `id("table")` | The id of a row in the named table. |
| `userId()` | The `userId` of a person. Use it, never `string()`, for a field that names a user: see [Sign-in](#sign-in). |

Chain `.optional()` to allow a missing value, or `.default(value)` to fill one in. Field and table names start with a letter and hold letters, digits and underscores. `id`, `createdAt` and `updatedAt` are added to every row and cannot be field names.

`.index("name", ["field", ...])` declares an index. Every query reads through an index. Each table also has the index `by_creation`, in creation order, which you do not declare.

A deploy changes the schema in place. A deploy that removes a table that still has rows stops and names the table and its row count. Deploy again with `nook deploy --delete-table <table>=<count>` to delete it.

## Read and write the database

Every database call is async. Await or return each one.

| Call | Returns |
|---|---|
| `ctx.db.notes.get(id)` | The row, or `null`. |
| `ctx.db.notes.withIndex("by_owner", (q) => q.eq("ownerId", id))` | A query over the index. The range takes `eq`, `gt`, `gte`, `lt` and `lte` on the index fields, in index order. Leave it out to read the whole index. |
| `.order("asc")` or `.order("desc")` | The same query in that order. |
| `.collect()` | Every matching row. |
| `.take(n)` | The first `n` rows. |
| `.first()` | The first row, or `null`. |
| `.paginate({ cursor, numItems })` | `{ page, continueCursor, isDone }`. Pass `continueCursor` back as `cursor` for the next page, and `null` for the first. |
| `ctx.db.notes.insert({...})` | The new row, with `id`, `createdAt` and `updatedAt`. |
| `ctx.db.notes.update(id, {...})` | The changed row, or `null` when there is none. |
| `ctx.db.notes.delete(id)` | `true` when a row was deleted. |

Only mutations and endpoints that are not read-only can write. Tables have no `where`, `orderBy`, `limit` or `all`. Each would read the whole table, so calling one throws, and `nook dev` warns when server code calls one.

Each function call has a budget for database work, listed under [Limits](#limits). A loop over `paginate()` inside one call shares that budget. For totals over more rows than one call can read, keep a summary row up to date as you write.

## Queries, mutations and actions

Wrap each function in `query`, `mutation` or `action`. Arguments come after `ctx`:

```ts
mutations: {
	rename: mutation(async (ctx, id: string, title: string) => { /* ... */ })
}
```

An action reads through `ctx.db` but cannot write. Its arguments may be 16 KiB, its result 48 KiB, and it stops after five seconds. Use an action for slow reads or outbound calls whose result the page asks for once.

To let a browser agent call a function as a tool, pass `{ tool: { description, args } }` as the second argument. `args` maps names to `string()`, `number()`, `boolean()` or `id(...)`. The function then takes one object, and the client calls it with that object:

```ts
addTodo: mutation(
	async (ctx, args) => { /* args.text */ },
	{ tool: { description: "Add a todo for the current user.", args: { text: string() } } }
)
```

Leave out `args` for a tool that takes no input. The function then takes only `ctx`, as in `mutation(async (ctx) => { /* ... */ }, { tool: { description: "Clear the done todos." } })`.

## Endpoints

```ts
import { endpoint, json, text } from "nook/server";

endpoints: {
	incoming: endpoint({ method: "POST", path: "/webhooks/incoming" }, async (ctx, req) => {
		if (req.headers.get("x-webhook-secret") !== ctx.env.WEBHOOK_SECRET) {
			return text("unauthorized", { status: 401 });
		}
		const payload = await req.json<{ body: string }>();
		await ctx.db.messages.insert({ body: payload.body });
		return json({ ok: true });
	})
}
```

- `GET` and `HEAD` endpoints are read-only unless the route sets `readOnly: false`. Other methods can write unless it sets `readOnly: true`.
- `req` has `method`, `path`, `url`, `headers.get(name)`, `query` (a `URLSearchParams`), and the body readers `text()`, `json()` and `bytes()`, which you can call more than once.
- Answer with `json(value)`, `text(value)`, `empty()` or `redirect(url)`. Each takes `{ status, headers }` as a last argument.
- These paths belong to Nook: `/`, `/index.html`, `/client.js`, `/auth/...`, `/__nook/...` and `/__span/...`. A build with an endpoint on one of them fails.
- An endpoint caller is not signed in unless it sends a session. Check a shared secret from `ctx.env` for machine callers. A CLI token does not authenticate a caller of an app endpoint.

## Sign-in

Every visitor gets a guest session without any setup. A person with an account on the server can also sign in. The server's own sign-in page handles that, and the app never sees a password.

`ctx.auth` on the server and `useAuth()` on the client describe the caller:

| Field | Meaning |
|---|---|
| `userId` | A stable id for the person, or `null` without a session. A signed-in person has the same id in every app on the server, such as `local:usr_...`. A guest's id starts with `guest:`. |
| `isGuest` | `true` for a guest session. |
| `isSignedIn` | `true` for a person who signed in. `isGuest` and `isSignedIn` are never both true, and both are false without a session. |
| `provider` | `"local"` for a person who signed in on this server, `"guest"` for a guest, `null` without a session. |
| `displayName`, `email`, `emailVerified`, `picture` | Profile data, when the account has it. Never use them to decide access. |

- `ctx.auth.requireIdentity()` returns the caller and throws without a session. Queries, mutations and actions always have a session, because the live connection refuses a visitor without one. So a table that every visitor shares needs no such check: call it when you need the caller's `userId`, for data that belongs to a guest or a person. An endpoint can be called without a session.
- `ctx.auth.requireSignedIn()` throws unless the caller signed in.
- `app({ auth: { requireSignIn: true } })` refuses every query, mutation, action and live connection until the caller signs in. The page still loads, so it can show a sign-in button. Client checks alone protect nothing: always check on the server.
- Filter rows by the caller's `userId`, and check ownership again before an update or a delete. A `userId` is not a credential.
- When a guest signs in, the fields declared with `userId()` that hold the guest's id move to the person's id. Ids kept in `string()` fields do not move. `auth.onGuestUpgrade(ctx, { guestUserId, userId })` runs first, in the same transaction, for merge rules of your own.

On the client:

```tsx
import { SignIn, signOut, useAuth } from "nook/client";

export function Account() {
	const auth = useAuth();
	if (auth.isLoading) return null;
	return auth.isSignedIn
		? <button type="button" onClick={() => signOut()}>Sign out {auth.displayName}</button>
		: <SignIn />;
}
```

- `SignIn` is a button and `signIn()` the same thing as a function. Both send the browser to the server's sign-in page and back.
- `signOut()` ends the person's session in this app and revokes its refresh token. It does not sign them out of other apps.
- `auth.isLoading` is true while the client confirms a session it did not get with the page. Render nothing until it is false, so that signed-out content does not flash.
- When `auth.error` is set, the session could not be confirmed. Offer `retryAuth()` and the sign-in button, and keep data components unmounted.
- `canAccessApp()` says whether the current caller may use the app's data, given `requireSignIn`.
- For your own `fetch` to an endpoint, send `getIdentity().token` in the `X-Nook-Token` header. The `Authorization` header is left to the app. A same-origin request carries the guest cookie without that header.

In `nook dev`, sign-in works only when `NOOK_AUTH_BASE_URL` names a Nook server, as in `NOOK_AUTH_BASE_URL=https://nook.example.test nook dev`, and that server runs with `NOOK_ALLOW_LOOPBACK_CLIENTS=true`. Guests work without either.

## File storage

```tsx
import { storage } from "nook/client";

const uploaded = await storage.upload(file, { public: true });
// { key: "public/<32 hex>", url: "https://notes-nook.example.test/storage/public/<32 hex>", size, contentType }
await storage.delete(uploaded.key);
```

- When the app sets `auth: { requireSignIn: true }`, every request for a file needs a signed-in person, for public files too. The rules below apply on top of that.
- On a server, an upload needs a signed-in person, unless the server sets `NOOK_ALLOW_GUEST_UPLOADS=true`. In `nook dev`, a guest can upload too.
- In an app without `requireSignIn`, a public file's `url` works for anyone who has it, without a session.
- Opening a file's `url` in the browser shows it only when it is an image other than SVG, audio, video, plain text or JSON. Every other file, SVG included, downloads instead, because the browser could run it as a page on the app's address. `<img>`, `<audio>`, `<video>` and `fetch` read every type, so show an uploaded SVG with `<img src={uploaded.url}>`. Uploads of HTML, JavaScript and executables are refused.
- Reading a private file follows the upload rule. On a server, it needs a signed-in person, unless the server sets `NOOK_ALLOW_GUEST_UPLOADS=true`, in which case a guest session is enough. In `nook dev`, a guest session is enough. The server does not check who uploaded the file, so anyone who may read private files and learns the key can read it. The keys are random. A browser reads a private file with the identity token in the URL, as `?nook_token=`.
- Only the person who uploaded a file can delete it from the app. The owner can delete any file with `nook storage delete`.
- Files count against `NOOK_LIMIT_FILE_BYTES` and `NOOK_LIMIT_STORAGE_BYTES_PER_OWNER`.

## Server environment

Put secrets and settings for the server code in `.env.nook.server`, one `NAME=value` per line, and read them with `ctx.env.NAME`.

```text
WEBHOOK_SECRET=change-me
```

- `nook dev` reads the file when it starts.
- `nook deploy` sends the file's contents, and the server replaces the app's stored environment with them. An empty file clears it. Without the file, the server keeps what it has, so a deploy from a checkout without secrets removes none.
- The values exist only on the server, at run time. They are not in the build, the client bundle, `nook inspect`, or `nook build`'s artifact.
- Never put a secret in `client/` or `shared/`.

## Outbound requests

Call the global `fetch(url, options)` in a query, mutation, action or endpoint. On a server the request leaves from the server's container. A request counts against the function's time limit and holds up other writes of the app while a mutation waits for it. Fetch small batches per call.

Nook has no scheduler. For periodic work, have an outside scheduler call a `POST` endpoint that checks a secret, and return a cursor for the next call.

## Client API

Export a component named `App` from `client/index.tsx`. With a type-only import of the server definition, the client knows every function's name, arguments and result:

```tsx
import { createClient } from "nook/client";
import type app from "../server/index";

const client = createClient<typeof app>();

export function App() {
	const notes = client.useQuery("myNotes") ?? [];
	const addNote = client.useMutation("addNote");
	return <button type="button" onClick={() => void addNote("hello")}>Add ({notes.length})</button>;
}
```

| From `nook/client` | What it does |
|---|---|
| `createClient<typeof app>()` | A typed client with `useQuery`, `useMutation`, `useAction`, `usePaginatedQuery` and `storage`. |
| `useQuery(name, ...args)` | The query's result, or `undefined` until the first one arrives. It updates when the data changes. |
| `useMutation(name)` | A function that runs the mutation and returns a promise of its result. |
| `useAction(name)` | A function that runs the action and returns a promise of its result. |
| `usePaginatedQuery(name, args, { initialNumItems })` | Pages of a query that uses `paginate()`. The first page holds 20 rows unless `initialNumItems` says otherwise. |
| `Router`, `Routes`, `Route`, `Link`, `navigate`, `useLocation`, `useNavigate`, `useParams` | Client-side pages. There is no routing by file name. |
| `ErrorBoundary` | Catches a rendering error. Nook already wraps `App` in one. |
| `useAuth`, `SignIn`, `signIn`, `signOut`, `getIdentity`, `retryAuth`, `canAccessApp`, `decodeIdentityClaims` | Sign-in, described under [Sign-in](#sign-in). |
| `storage` | File storage, described under [File storage](#file-storage). |

The untyped hooks `useQuery`, `useMutation`, `useAction` and `usePaginatedQuery` are exported too.

## Limits

These hold on a server. The server's owner can change the ones that have a setting.

| What | Limit | Setting |
|---|---|---|
| Artifact sent by one deploy | 16 MiB | `NOOK_LIMIT_ARTIFACT_BYTES` |
| One stored file | 25 MiB | `NOOK_LIMIT_FILE_BYTES` |
| All files of one owner's apps | 10 GiB | `NOOK_LIMIT_STORAGE_BYTES_PER_OWNER` |
| Rows in one app | 1,000,000 | `NOOK_LIMIT_APP_ROWS` |
| Bytes in one app's database | 1 GiB | `NOOK_LIMIT_APP_BYTES` |
| One write transaction | 5 seconds | `NOOK_LIMIT_TRANSACTION_MS` |
| Actions running at once on the whole server | 8 | `NOOK_LIMIT_ACTION_WORKERS` |
| Rows read by one function call | 5000 | none |
| Rows returned by one function call | 1000, also the largest `numItems` | none |
| Bytes read by one function call | 4 MiB | none |
| Writes by one function call | 1000 | none |
| One field value | 64 KiB | none |
| One index key | 2048 bytes | none |
| Action arguments, result, time | 16 KiB, 48 KiB, 5 seconds | none |
| Endpoint request body | 2 MiB | none |
| One message from the page to the server | 64 KiB | none |
| Mutations and actions running at once on one page's connection | 4 | none |
| Queries open at once on one page's connection | 128 | `NOOK_LIMIT_SUBSCRIPTIONS_PER_CONNECTION` |
| Guest sessions started from one address, across all apps | 100 per 15 minutes | none |
| Log kept per app | 30 days, at most 5 MiB, on disk. `nook logs` shows the newest 100 entries. | none |
