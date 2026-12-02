# Nook app instructions

Treat this app directory as the whole app. Use Nook's built-in APIs and the `{{NOOK_CLI_COMMAND}}` CLI.

The full documentation ships with the CLI. `{{NOOK_CLI_COMMAND}} docs` lists the pages, and `{{NOOK_CLI_COMMAND}} docs <page>` prints one:

- `{{NOOK_CLI_COMMAND}} docs app-api`: tables, queries, mutations, actions, endpoints, sign-in, file storage, server environment, client API and limits.
- `{{NOOK_CLI_COMMAND}} docs cli`: every command and flag.
- `{{NOOK_CLI_COMMAND}} docs first-app`: create, run, deploy and inspect an app, step by step.

## Limits to check first

- App code cannot use npm packages or Node.js built-ins. Do not install app dependencies.
- Database fields are `string()`, `boolean()`, `number()`, `id(...)` and `userId()`. Chain `.optional()` or `.default(value)` on any field.
- `{{NOOK_CLI_COMMAND}} dev` keeps data and uploaded files in memory. They are gone when it stops.
- Deployed code runs inside the Nook server with full access to it. The server's owner trusts the code you deploy.

## App structure and APIs

- `server/index.ts` default-exports the `app()` definition. Put server code in `server/`. Import from `nook/server` or relative server and shared files.
- `client/index.tsx` exports `App`. Put client code in `client/`. Import from `nook/client`, `preact`, `preact/hooks`, `preact/jsx-runtime`, `preact/jsx-dev-runtime`, or relative client and shared files.
- Keep `shared/` pure TypeScript. Do not import DOM APIs, Node.js built-ins, server environment values or Nook runtimes there.
- In client code, use `import type app from "../server/index"` and `createClient<typeof app>()` for typed queries, mutations and actions. Query hooks return `undefined` until the first result arrives.
- Database calls are async. Await or return every one. Declare indexes with `.index(name, fields)` and query with `withIndex`. Use `by_creation` for unfiltered queries in creation order. Do not use `where`, `orderBy`, `limit` or `all`: they throw.
- Queries and actions cannot write to the database. Use mutations or endpoints for writes. Filter user-owned data by the caller's `userId`, and check ownership again before an update or a delete.
- Every visitor gets a guest session without setup. Use `ctx.auth` on the server and `useAuth()` on the client. A user id is not a credential. Do not invent guest ids or check their prefixes.
- Use `ctx.auth.requireIdentity()` for data that belongs to a guest or a signed-in person, and `ctx.auth.requireSignedIn()` for account-only operations. `isGuest` and `isSignedIn` are separate checks, and neither is true without a session.
- Set `auth: { requireSignIn: true }` in `app()` to refuse all data operations until sign-in. Client checks alone protect nothing. On the client, gate data components on `canAccessApp()` from `nook/client`.
- If `auth.error` is set, show `retryAuth()` and the sign-in button, and keep data components unmounted until sign-in recovers.
- Declare user fields with `userId()` from `nook/server`, never `string()`. When a guest signs in, `userId()` fields move to their account. `userId()` grants no access: keep owner filters and ownership checks.
- Use `auth.onGuestUpgrade` only for merge rules of your own. It runs before the automatic move, in the same transaction. Plain strings and profile text do not move.
- Add sign-in with `SignIn` or `signIn()` from `nook/client`. People sign in with their account on the Nook server. For your own `fetch` to an endpoint, send `getIdentity().token` in the `X-Nook-Token` header. `Authorization` belongs to the app.
- Read server secrets through `ctx.env`, with values in `.env.nook.server`. They are not available at build time. Never put secrets in client or shared code. A deploy replaces the server's copy with the file's contents, an empty file clears it, and a missing file keeps what the server has.
- Use complete Tailwind class names in JSX. Nook compiles CSS from the classes it finds. Use inline styles for values computed at run time. Do not add CSS files, CSS modules, PostCSS or a separate Tailwind build.
- Use the router from `nook/client` for pages. There is no routing by file name. Use `endpoint({ method, path }, handler)` from `nook/server` for webhooks and other HTTP callers.
- To let browser agents use the app, pass `{ tool: { description, args } }` as the second argument to `query`, `mutation` or `action`. Build `args` from `string()`, `number()`, `boolean()` and `id(...)`. The function then takes one object. Without `args`, it takes only `ctx`.
- The only static file is the favicon: `favicon.svg`, `favicon.ico`, or the `favicon` option in `app()`. Use `storage` from `nook/client` for files people upload.
- Call the global `fetch(url, options)` inside a handler for outside data. It shares the handler's time budget. Nook has no scheduler: for periodic work, have an outside scheduler call a `POST` endpoint that checks a secret from `ctx.env`.

## Run and verify

Run commands from this app directory. Start the dev server in a terminal session that can stay open:

```sh
{{NOOK_CLI_COMMAND}} dev
```

Keep it running. Build the requested app, then test it at the URL that `{{NOOK_CLI_COMMAND}} dev` printed. From another terminal, read the logs and the data:

```sh
{{NOOK_CLI_COMMAND}} logs --port 3000
{{NOOK_CLI_COMMAND}} db dump --port 3000
```

Use the dev server's port if it is not 3000. Fix build and runtime errors before you deploy. When the app stores private data, check it with separate browser profiles, or run `{{NOOK_CLI_COMMAND}} auth as <name>` before you start `{{NOOK_CLI_COMMAND}} dev` to act as one named guest.

## Deploy and verify

Deploying needs the CLI signed in to a Nook server (`{{NOOK_CLI_COMMAND}} auth status` says whether it is), or `NOOK_API` and `NOOK_TOKEN` set. After the local checks pass:

```sh
{{NOOK_CLI_COMMAND}} deploy
```

Open the URL it prints and test the requested behaviour. Inspect the deployed app with the app id it printed, which is also in `nook.json`:

```sh
{{NOOK_CLI_COMMAND}} inspect <app-id>
{{NOOK_CLI_COMMAND}} logs <app-id>
```

Commit `nook.json`, so that the next deploy updates this app. Report the working URL and the checks you ran.
