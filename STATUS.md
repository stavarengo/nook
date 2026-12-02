# Nook status

What is verified, and how to run each check yourself. For what the server does not do yet, read [Security](docs/security.md) and [Operations](docs/operations.md).

## Build and check from a checkout

For a local build, install Node.js 22.18 or newer and the pnpm version in `package.json`. In the root of the checkout, run `pnpm install --frozen-lockfile`, then `pnpm check`. After the build, `pnpm pack` writes the versioned CLI tarball. For a released CLI or server, follow [Self-hosting](docs/self-hosting.md).

`pnpm check` runs these in order and stops at the first failure:

1. `pnpm build` compiles `src/` to `dist/`.
2. `node scripts/check-names.mjs` fails on names that must not appear. Anywhere: a domain Nook does not own, and commands that fetch a package named `nook` with npm or npx. In `src/`, `templates/` and the docs: a sign-in provider's name. In the docs and templates: words for a kind of service Nook is not. In every other file: a word Nook does not use for one of its own things, such as another name for an app id. It also checks file and directory names.
3. `node scripts/check-settings.mjs` fails when the code or the Compose files read a setting that [docs/configuration.md](docs/configuration.md) does not document, or when any page names a setting that nothing reads.
4. `node scripts/check-cli-docs.mjs` fails when a line of `nook help`, `nook admin --help` or `nook serve --help` is missing from [docs/cli.md](docs/cli.md), when a flag has no description there, when a page shows a `nook` command that the help does not allow, or when a page names a `nook docs` page that does not exist.
5. `node scripts/check-links.mjs` fails when a relative link, heading anchor or image points at nothing. It also checks GitHub file links on `main` against the checkout. It does not contact external sites or check links to other Git revisions.
6. `node scripts/check-package.mjs` packs and unpacks the CLI, or checks the tarball given as its argument, refuses any file in it that git does not track, apart from the build output in `dist/`, runs its `bin/nook.js --version`, checks the server setup files, the shipped pages and their links inside that directory, and compares release numbers in the pages with `package.json`. This covers numbered tarballs, versioned release URLs, numeric Nook image tags and numbers introduced as a release, version or image tag.
7. `pnpm typecheck` type-checks `src/` and `tests/`.
8. `pnpm test:run` runs the test suite under the test guard in `tests/helpers/guard.ts`.

Five areas have scripts that break `dist/` on purpose and confirm that a test fails:

- `tests/cli-base/mutations.mjs`
- `tests/client/mutation-check.mjs`
- `tests/dev/planted-bugs.mjs`
- `tests/database/mutations.sh`
- `tests/platform/planted-bugs.mjs`

`tests/cli-remote`, `tests/core` and `tests/server` have no such script yet.

## Known limits of the self-hosted server

Accepted for a personal server, each with the reason and what would lift it.

- **Every deploy of new app code keeps the old code in memory until a restart.** Node cannot unload an ES module. A redeploy of code the app already runs, such as one that only changes the server environment, reuses the loaded module (`tests/apps/redeploy.test.ts`); new code costs about 83 KiB of heap per deploy for a 96 KB server bundle, measured over 100 deploys in one process. A restart frees it all. Lifting it needs app code loaded outside the main module graph, in a worker or a separate process.
- **The watchdog's last resort needs an init process.** It ends a stuck server by pausing the main thread and exiting from it, which works as PID 1. When the main thread cannot be paused within 5 s, for example inside a long native SQLite call, it sends itself SIGKILL, which Linux ignores for PID 1 inside a container. `deploy/compose.yml` sets `init: true`; a bare `docker run` needs `--init`.
- **An archived app's logs are not reachable through `/__nook/logs` or `nook logs`,** because every request to an archived app answers 503 before its runtime. They stay on disk and `recentAppLogs` in `src/platform/apps/logs.ts` reads them for any app state.
- **`nook admin purge` waits a minute after termination,** so a request the app was serving when it was terminated cannot write into a directory after it is removed.

## Checks against the real stack

These need Docker, take minutes, and are not part of `pnpm check`. Both read an untracked env file in the shape of `deploy/.env.local.example`: hostnames, the paths of a TLS certificate, its key and its authority, and the owner's password. Copy the example to `tmp/stack-check.env` and fill it in. Use dedicated test projects and an image tag of your own. Set `COMPOSE_PROJECT_NAME=nook-stack-check` in the test env file for the stack and browser checks. The docs check takes its project name from `NOOK_DOCS_PROJECT` in the shell. Teardown removes the test project's volumes. The local Traefik uses ports 80 and 443 on `127.0.0.1` by default. Choose free ports in the test env file and run the checks one at a time.

`scripts/e2e.mjs` builds the image, starts `deploy/compose.yml` with `deploy/compose.local.yml`, and drives the stack from outside and from a separate CLI container: health over TLS, the non-root user, a token from `nook admin`, two deploys answering on their own addresses, a live query over a TLS WebSocket, data kept across a stop and across a `SIGKILL`, a browser-style sign-in and sign-out, inspection refused without a credential, and `nook check-proxy` passing behind the stack's Traefik and failing behind one that `scripts/e2e-rewriting-proxy.yml` makes rewrite the security headers. Then it removes every container, network and volume it created.

```sh
node scripts/e2e.mjs --project nook-stack-check --env-file tmp/stack-check.env
```

`--keep` leaves the stack running for a look in the browser.

`scripts/e2e-docs.mjs` runs the shell blocks marked for the server or laptop in the [README](README.md#install-the-cli), [Self-hosting](docs/self-hosting.md), [Your first app](docs/first-app.md) and [Operations](docs/operations.md). It serves the packed release tarball over local HTTP and pushes a locally built image to a temporary registry. A fresh server directory gets the Compose file and backup helpers from that tarball. Compose pulls the image, and a clean Node.js 22 container installs the CLI by URL with npm. GitHub and GHCR are the two download locations this check substitutes. The server reads its bootstrap password from the test Compose secret while the page creates and empties the example password file. For a foreground block it checks the shell's exit status and matches any output shown on the page. For the background dev server it waits for the documented startup output. The script prints which blocks it skips and why. The recovery checks exercise failed backups, damaged archives, interrupted switches, rollback and retirement. They compare rows and uploaded bytes through the app. Teardown checks for leftover containers, networks and volumes. Running `NOOK_DOCS_PROJECT=nook-docs-check node scripts/e2e-restore.mjs --env-file tmp/stack-check.env` starts the same stack and app fixture.

```sh
NOOK_DOCS_PROJECT=nook-docs-check node scripts/e2e-docs.mjs --env-file tmp/stack-check.env
```

`scripts/proof/run.mjs` drives headless Chromium inside Docker against a stack that `scripts/e2e.mjs --keep` left running. It runs a flow script (`scripts/proof/flow.mjs` by default) at a desktop and a phone viewport, fails on unmet expectations, console errors, failed requests or TLS errors, and writes screenshots, videos and `report.json` to `--out`:

```sh
node scripts/proof/run.mjs --env-file tmp/stack-check.env --out tmp/proof
```

## Last verified

- `pnpm check` passed the build, type-checking and all 1,159 tests. The documentation checks covered settings, CLI help and links in both the checkout and the unpacked CLI.
- The planted-bug suites caught all 307 faults (24 in the CLI, 26 in the browser client, 113 in the dev server and app runtime, 49 in the database and 95 in the platform).
- `scripts/e2e.mjs` passed all 14 steps. On the running stack, `scripts/proof/run.mjs` passed nine browser steps each at desktop and phone sizes, producing 47 screenshots and two videos.
- `scripts/e2e-docs.mjs` passed the install, self-hosting, app and operations command blocks. The four skips cover setting the laptop's certificate authority, adding a member from a password file, resetting the owner’s password and purging an app that is still active.
- The volume recovery checks compared rows and uploaded bytes after a volume switch, after undo and on a fresh host. They also covered backups while the stack was down, custom overrides, missing reference containers and interrupted volume retirement.
- The packed CLI and Docker image carry the repository's MIT notice. Both production app bundles contain the full notice. A new starter and one added to a directory with its own README both include the starter licence.
