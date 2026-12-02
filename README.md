<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/readme/wordmark.dark.png">
  <img src=".github/readme/wordmark.light.png" alt="Nook" width="200">
</picture>

**Run small full-stack TypeScript apps on a server you host, for yourself and the people you invite.**

[Self-hosting](docs/self-hosting.md) · [Your first app](docs/first-app.md) · [App API](docs/app-api.md) · [CLI](docs/cli.md) · [Security](docs/security.md) · [Limits](#what-nook-is-and-is-not)

<img src=".github/readme/hero.png" alt="The Nook web console listing three running apps, next to one of those apps open on a phone" width="880">

</div>

You write an app as a few server functions over a database, plus a Preact page. You run it on your machine with `nook dev` and put it on your server with `nook deploy`. The server is one Docker container behind Traefik. It gives every app its own address, database, file storage and sign-in, and it has a web console where you see each app's logs, data and files.

> [!IMPORTANT]
> Deployed code runs inside the server process, with full access to the server and to every other app. Deploy only code you trust. [Security](docs/security.md) lists what the server defends and what it does not. To report a vulnerability, follow [SECURITY.md](SECURITY.md).

This repository holds all of it: the `nook` CLI, the server (`nook serve`), the browser library for apps, the Docker image and the Compose files. At run time the server needs no outside service.

## Start here

| You want to | Read |
|---|---|
| Run a Nook server at home or on a VPS | [Self-hosting](docs/self-hosting.md), then [Operations](docs/operations.md) and [Security](docs/security.md) |
| Look up a server setting | [Configuration](docs/configuration.md) |
| Build and deploy an app | [Your first app](docs/first-app.md), then [App API](docs/app-api.md) and [CLI](docs/cli.md) |
| Let a coding agent build and deploy apps | [Give a coding agent access](docs/self-hosting.md#give-a-coding-agent-access) |
| Change the server itself | [Architecture](docs/architecture.md) and [STATUS.md](STATUS.md) |

The CLI carries the same pages: `nook docs` lists them and `nook docs <page>` prints one. A coding agent with only the CLI installed can read them that way.

## Install the CLI

On the machine where you write apps, use Node.js 22.18 or newer and the npm that comes with it. Install Nook from its GitHub release.

<!-- check: laptop -->
```sh
npm install -g https://github.com/stavarengo/nook/releases/latest/download/nook.tgz
nook --version
nook docs
```

Keep the full GitHub URL because the npm registry name `nook` belongs to an unrelated package.

The CLI prints its version and lists the guides it installed. Run the install command again to update. [Self-hosting](docs/self-hosting.md) shows how to pin a CLI version and run the server with Docker Compose and the `ghcr.io/stavarengo/nook` image.

## What an app looks like

An app is a server file and a page. This is the code of a guestbook:

```ts
// server/index.ts
import { app, mutation, query, string, table } from "nook/server";

export default app({
  name: "Guestbook",
  schema: { entries: table({ text: string() }) },
  queries: {
    entries: query((ctx) => ctx.db.entries.withIndex("by_creation").order("desc").collect())
  },
  mutations: {
    sign: mutation((ctx, text: string) => ctx.db.entries.insert({ text }))
  }
});
```

```tsx
// client/index.tsx
import { createClient } from "nook/client";
import type app from "../server/index";

const client = createClient<typeof app>();

export function App() {
  const entries = client.useQuery("entries") ?? [];
  const sign = client.useMutation("sign");
  return (
    <button type="button" onClick={() => void sign("hello")}>
      Sign ({entries.length} so far)
    </button>
  );
}
```

The page updates by itself when the data changes. After three clicks on Sign, the console shows three rows in the deployed app's `entries` table:

<img src=".github/readme/console-data.png" alt="The Data tab of the Guestbook app in the Nook console, with three rows in the entries table" width="880">

[App API](docs/app-api.md) covers tables, indexes, sign-in, file storage, endpoints and limits.

## What Nook is, and is not

- One server for one owner or a few trusted owners. Deployed code runs inside the server process with full access to it, so deploy only code you trust. [Security](docs/security.md) lists what the server defends and what it does not.
- Nothing takes backups by itself. `nook admin backup` copies the data while the server runs. [Operations](docs/operations.md#backups) shows how.
- Apps can import only `nook/server`, `nook/client`, Preact and their own files. There are no other npm packages and no Node.js built-ins in app code.

[STATUS.md](STATUS.md#known-limits-of-the-self-hosted-server) lists the server's other known limits, each with its reason.

## Repository layout

| Path | What it holds |
|---|---|
| `src/cli/` | The CLI commands, and `src/cli/dev/` the app runtime that both `nook dev` and the server use. |
| `src/platform/` | The server: configuration, stores, the HTTP front, and the `accounts`, `apps` and `console` modules. |
| `src/client/`, `src/server.ts`, `src/database/` | The APIs that apps import, and the database layer. |
| `templates/todo/` | The starter that `nook new` copies. |
| `skills/nook/` | The agent skill that lets a coding agent build and deploy apps on a Nook server. [Self-hosting](docs/self-hosting.md#give-a-coding-agent-access) says how to use it. |
| `Dockerfile`, `deploy/` | The image and the Compose files. |
| `docs/` | The documentation. It ships inside the CLI package. |
| `scripts/` | The checks that `pnpm check` runs, and the stack checks. |
| `tests/` | The test suite. |

[STATUS.md](STATUS.md) says what has been verified and how to run each check. [RELEASING.md](https://github.com/stavarengo/nook/blob/main/RELEASING.md) says how to publish a release.

## Licence

Nook is MIT-licensed. It builds on the MIT-licensed [Lakebed](https://lakebed.dev) package and adds a server you can run yourself. When you redistribute Nook, keep the copyright and permission notices in [LICENSE](LICENSE). Production server and browser bundles include those notices. The browser bundle also includes the notices for Preact and Tailwind CSS.

The two console fonts use the SIL Open Font License 1.1. Each licence sits next to its font in `src/platform/console/assets/`.

Thanks to the Lakebed contributors for the app runtime and CLI.
