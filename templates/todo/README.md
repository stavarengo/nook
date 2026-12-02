# {{APP_TITLE}}

A Nook app. On a new machine with Node.js 22.18 or newer, install the CLI with `npm install -g https://github.com/stavarengo/nook/releases/latest/download/nook.tgz`. From this app directory, start the dev server:

```sh
{{NOOK_CLI_COMMAND}} dev
```

Deploy it to your Nook server with `{{NOOK_CLI_COMMAND}} deploy`. `{{NOOK_CLI_COMMAND}} docs first-app` walks through both, and `{{NOOK_CLI_COMMAND}} docs app-api` describes the APIs. If you need a server, `{{NOOK_CLI_COMMAND}} docs self-hosting` shows how to run the Nook image behind Traefik.

The starter has two client routes:

- `/`: the todo list.
- `/status`: a page that calls the `GET /api/status` endpoint.

Each browser session gets its own todo list. Sign in to keep the todos with your account. If the account already has todos, Nook combines the lists. Guest access is lost if the browser session is cleared or expires before sign-in. `{{NOOK_CLI_COMMAND}} dev` keeps todos in memory, so they are gone when it stops.

The server declares `ownerId: userId()`. It gets the caller with `ctx.auth.requireIdentity()` and filters their todos by that id. Nook moves those user references to the account when a guest signs in. It does not move ids stored as plain strings, or guess who owns old shared guest rows.

To require sign-in before any app data access, set `auth: { requireSignIn: true }` in `server/index.ts`. The app and its sign-in button still load.

With the default `requireSignIn: false`, you can call the endpoint directly:

```sh
curl http://127.0.0.1:3000/api/status
```

The app includes `favicon.svg`. Replace it, add `favicon.ico`, or set `favicon: "assets/icon.svg"` in `server/index.ts`.

## Starter licence

The MIT licence covers the starter files, including the default app icon. You choose the licence for your own code.

<details>
<summary>MIT licence</summary>

```text
Copyright (c) 2026 The Nook Authors
Copyright (c) 2026 Lakebed contributors
```

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

</details>
