---
name: nook
description: Build, run, deploy and check apps on the owner's self-hosted Nook server with the nook CLI. Use when asked to create or change a Nook app, to deploy one to the owner's Nook server, or to look at one that is deployed there, or when the working directory holds a nook.json file or a server/index.ts that imports "nook/server". Not for other hosting platforms, and not for administering the Nook server itself.
---

# Nook

Nook runs small full-stack TypeScript apps on a server the owner hosts. For an owner setting up the server, `nook docs self-hosting` shows how to run the published Docker image. You write the app, try it with `nook dev`, and put it on the server with `nook deploy`.

## Before you act

Check these without printing any secret:

```sh
command -v nook
test -n "$NOOK_API" && echo "NOOK_API is set"
test -n "$NOOK_TOKEN" && echo "NOOK_TOKEN is set"
nook auth status
```

You need `nook` on the PATH, `NOOK_API` set to the server's address (an https origin with no path), and `NOOK_TOKEN` set to one of the owner's tokens for that server. A token limited to one app is enough to deploy, inspect and read that app. Only creating a new app needs a personal token, which covers every app the owner has, so do not ask for one when you work on an app that is already deployed. `nook auth status` must print `Authenticated for <address> as <login>.` If anything is missing, or the status says otherwise, tell the owner exactly what is missing and stop. Do not guess an address. Do not run `nook auth login`, although error messages suggest it: it waits for a person in a browser. If the CLI is missing, give the owner the release install command for Node.js 22.18 or newer: `npm install -g https://github.com/stavarengo/nook/releases/latest/download/nook.tgz`. Keep the full URL because the npm registry name `nook` belongs to an unrelated package.

The CLI sends `NOOK_TOKEN` only to the server named by `NOOK_TOKEN_API`, or by `NOOK_API` when that is unset. If it says "Refusing to send NOOK_TOKEN", stop and report. Do not set `NOOK_TOKEN_API` or pass `--api` to get past it.

## Commands

`nook docs app-api` prints the reference for the code you write: tables, queries, mutations, endpoints, sign-in, the browser API and the limits. Read it before writing app code. `nook docs` lists the other pages.

`nook new <name>` creates the app in a new directory `<name>` of the current directory and prints `Created Nook app at <path>`. Then `cd <name>` and read the `AGENTS.md` it wrote.

`nook build` bundles the app without a server. It prints `Artifact written to <path>` and exits 0. A failure names the file. It does not check types, so exit 0 does not prove the types are right.

`nook dev --port 3000` serves the app locally and keeps running, so start it in the background with its output in a file, and stop it when you are done. Look for the line containing `Nook app running at` to find its address. Data lives in memory and is gone when it stops. While it runs, `nook logs --port 3000` prints what the app logged and `nook db dump --port 3000` prints its tables. If port 3000 is busy, use another port in all three commands.

`nook deploy` sends the app to the server. It prints `Created app.` or `Updated app.`, then a line `App: <address>` and a line `Inspect: nook inspect <app-id>`. It writes the app id to `nook.json`. Keep that file, and commit it if the project is in git.

To check a deployed app, pass its app id: `nook inspect <app-id>` lists its address, queries, mutations and endpoints, `nook logs <app-id>` prints its log, `nook db dump <app-id>` prints its rows. `nook apps list` lists the apps your token may see, each with its status, app id, name and address. With a personal token that is every app the owner has; with a token limited to one app, only that app. Also request the app's address, such as `curl -s --max-time 10 <address>/api/status` for the starter. If curl cannot verify the certificate or times out, rely on `nook inspect <app-id>` instead. No command calls a query or a mutation from the shell, so you cannot prove from here that adding or changing data works on the server: check what you can with `nook dev` and the commands above, and say in your report which behaviour you did not exercise.

## Mistakes to avoid

- Run `nook dev`, `nook build` and `nook deploy` from the app's own directory, the one holding `server/index.ts`. Check with `pwd` first. In another app's directory, `nook deploy` updates that app.
- A deploy from a directory without `nook.json` creates a new app, and you cannot take it back. `nook apps terminate` stops an app but keeps its data, and its address is never given to another app. Only someone with access to the server host can delete the data, with `nook admin purge`. Deploy only the app you were asked for, never to try things out, and never a copy of an existing app. To change an app that is already deployed, work in the checkout that has its `nook.json`. If you have none, run `nook apps list` and ask the owner.
- Do not run `tsc` or install anything to check the code: `nook/server` is not a package you can install, and the name `nook` on a registry is someone else's. Use `nook build` and `nook dev`.
- App code may import only `nook/server`, `nook/client`, `preact` and its own files. No npm packages and no Node.js built-ins, so do not run an install in the app.
- `nook inspect`, `nook logs` and `nook db dump` without an app id read the dev server on localhost, not the deployed app.
- A deploy that removes or renames a table holding rows stops with the table name and row count. Report it. Do not add `--delete-table`.
- `.env.nook.server` holds the app's secrets. A deploy replaces the server's copy with this file, so an empty file clears it. Do not create, edit, print or commit it unless asked.
- Never print the token: not with `env`, `echo` or `set -x`, not in a log, a commit or your report. Do not run `nook token create`.
- If a command fails with `fetch failed`, the server may use a certificate from a private authority. Do not turn off certificate checks. Report it, because the owner has to set `NODE_EXTRA_CA_CERTS`.
- A token limited to one app cannot create apps. If a first deploy is refused for that reason, report it.

## Do not do without being asked

Nothing that destroys data or stops an app: `nook apps archive`, `nook apps terminate`, `--delete-table`, `nook storage delete`, `nook domains remove`, `nook token revoke`, `nook auth logout`. Do not point the CLI at any server other than the one in `NOOK_API`.

## Report back

Give the owner the app's address, its app id, and what you checked.
