# How the server is put together

For a maintainer who changes the server, or who builds another implementation of its interfaces on the same core. It describes the code as it is, file by file, and names the places where it falls short of its own design.

## One process

`nook serve` runs everything in one Node.js process: the console, the control API, the sign-in service and every deployed app. They share one HTTP listener, one log, and the stores in the data directory. Only an app's actions run in a child process. That process is forked from `src/cli/action-worker.ts` and gets the environment `{ NODE_ENV: "production" }`.

The start, in `startPlatformServer` in `src/platform/serve.ts`:

1. `parseConfig` in `src/platform/config.ts` reads the environment into a `PlatformConfig`: three origins, the app URL template, the data directory, the port and the `PlatformLimits`. It touches nothing on disk, and throws a `ConfigError` that names the first bad variable.
2. `takeOwnerBootstrap` in `src/platform/bootstrap.ts` reads the first-owner settings and deletes them from `process.env`.
3. `prepareDataDir` and `lockDataDir` in `src/platform/data-dir.ts` create the layout and take an exclusive SQLite lock on `nook.lock`, which the operating system drops when the process dies.
4. `openPlatformDatabase` in `src/platform/sqlite-stores.ts` opens `platform.sqlite` and returns the `PlatformStore` and the `IdentityStore`. The app storage is opened next to it. `ensureOwner` creates the first owner when none exists.
5. The `PlatformServices` object is built: config, paths, both stores, the app storage, the secrets from `src/platform/secrets.ts`, the logger, and three services that modules provide.
6. Each module in `platformModules` in `src/platform/modules.ts` runs its `setup`, in order, and returns its routes, the services it provides, and a `close`.
7. `createFront` in `src/platform/http.ts` builds the one listener, and the server listens.

The stop runs in reverse. The front answers 503 and waits up to 8 seconds for requests in flight, the modules close, and then every database is checkpointed and closed.

## Modules and routes

A module is a `PlatformModule` from `src/platform/module.ts`: a name and a `setup(services)` that returns `ModuleParts`. There are three:

| Module | File | Gives |
|---|---|---|
| `accounts` | `src/platform/accounts/index.ts` | The sign-in service and its pages on the sign-in origin, the account routes of the control API, and `services.signIn`. |
| `apps` | `src/platform/apps/module.ts` | The app host, the app routes of the control API, `services.appReader` and `services.setAppStatus`. |
| `console` | `src/platform/console/index.ts` | The web console on the console origin. |

Each route belongs to exactly one of three origins: `console`, `api` or `signIn`. They all default to `NOOK_PUBLIC_URL`. The front keeps a route table per host and refuses to start when two modules register the same method and path on one host. A module that needs another module's service reads it from `services` when a request arrives, never during `setup`. Reading it too early throws.

## The front

`createFront` in `src/platform/http.ts` dispatches every request by its `Host` header:

- A platform host goes to that host's route table. The front reads the body up to the route's `maxBodyBytes`, or `limits.requestBodyBytes`, and hands the route a `Request` whose URL carries the configured origin, never the `Host` header. A path that no route serves gets a JSON 404, unless a browser asks for a page and a module gave the host a `notFound` page, as the console does.
- A host that the app URL template turns into the name of a registered app goes to the `AppHost`, with the app's canonical origin.
- Any other host gets a 404. `/healthz` is answered by the front itself.

The front sets the security headers: a strict set on platform responses and a small set on app responses. It turns an `HttpError` into its status and message, and any other error into a 500 with the request id, logging the detail. WebSocket upgrades take the same path to the `AppHost`.

## Apps

`AppHostService` in `src/platform/apps/host.ts` owns every deployed app. For each app it builds an app runtime with `createAppRuntime` from `src/cli/dev/app-runtime.ts`, the same runtime that `nook dev` uses, configured for a server: no guest names from the URL, no error details in responses, inspection only with an owner's credential, and the server's limits.

A deploy runs in a fixed order, with a per-app lock:

1. Stage the artifact and import its server bundle, to reject a bundle that does not load.
2. Store it under `artifacts/<app id>/<content hash>`.
3. Store the server environment, when the deploy sent one, and record the version as intended.
4. Activate its schema in the app's database, in the running runtime or a new one.
5. Mark it active and clear the intended version.
6. Tell connected browsers to reload, and answer.

`AppHostService.start` repairs an app left between steps 3 and 5 by a crash: it activates the intended version, or drops it when that fails. `src/platform/apps/routes.ts` holds the app half of the control API, and `src/platform/apps/reader.ts` the read-only view the console uses.

## Ports: the interfaces the core depends on

The core depends on these interfaces, not on SQLite or the disk:

| Interface | File | Implementation here |
|---|---|---|
| `PlatformStore`: apps, credentials, CLI sign-ins, server environments, secrets, signing keys | `src/platform/stores.ts` | `SqlitePlatformStore` in `src/platform/sqlite-stores.ts` |
| `IdentityStore`: accounts, passwords, browser sessions, authorization codes, sign-in sessions | `src/platform/stores.ts` | `SqliteIdentityStore` in `src/platform/sqlite-stores.ts` |
| `AppStore`: each app's tables, transactions and change journal | `src/database/store.ts` | `SqliteAppStore` in `src/database/sqlite-store.ts`. `nook dev` uses `MemoryAppStore`. |
| `StorageProvider`: stored files | `src/storage.ts` | `DiskStorageProvider` in `src/disk-storage.ts`. `nook dev` uses `MemoryStorageProvider`. |
| `AppHost`: serving the apps' HTTP and WebSocket traffic | `src/platform/module.ts` | `AppHostService` in `src/platform/apps/host.ts` |
| `SignInService`: the key document and the session check that app runtimes call | `src/auth.ts` | from `createSignInTokens` in `src/platform/accounts/tokens.ts` |
| `PlatformLimits` | `src/platform/config.ts` | read from `NOOK_LIMIT_*` |

Every app and every credential carries the id of its owning account, and nothing in `src/` asks which implementation of these interfaces it runs on.

These parts are not behind an interface yet:

- **How a person proves who they are.** `src/platform/accounts/sign-in.ts` checks the password itself with `verifyPassword` from `src/platform/passwords.ts`. Another login method means changing that file.
- **Which class holds the app databases.** `services.apps.databases` in `src/platform/module.ts` is typed as `SqliteAppStore`, not as the `AppStore` interface, because the server calls methods the interface does not have, such as `release`. A second database backend means widening the interface first.
- **How app code runs.** `AppHostService` calls `createAppRuntime` and imports each server bundle into the server process. Isolated execution needs a different `AppHost`. The app runtime itself has no seam for it.

## Where implementations are chosen

`startPlatformServer` in `src/platform/serve.ts` is the one place that picks the concrete classes. It opens SQLite for the `PlatformStore` and the `IdentityStore`, creates the app storage in `services.apps` (the `SqliteAppStore`, the `DiskStorageProvider`, the `ArtifactStore` and the `AppLogStore`), and takes the module list. Modules wire what they are given and choose no implementation. Another implementation supplies its own `startPlatformServer` and module list. `nook admin` opens the data directory with the same classes, as a separate program that also works while the server is stopped.

## Data and its format

`src/platform/data-dir.ts` names every path under the data directory, and [Operations](operations.md#data) lists them. `openMigratedDatabase` in `src/platform/sqlite.ts` opens each platform SQLite file:

- `PRAGMA application_id` marks the kind of file, and another kind is refused.
- `PRAGMA user_version` is the number of migrations applied. A file newer than the code is refused.
- Before it migrates a file that has data, it copies it with `VACUUM INTO` to `snapshots/`, then runs the pending migrations from `src/platform/migrations.ts` in one transaction.

Write a new migration as the next numbered entry in `PLATFORM_MIGRATIONS`. Never edit one that has shipped. The app databases have their own format version, checked in `src/database/sqlite-store.ts`.

## Checks

`pnpm check` builds, runs the name check over every file and the settings, CLI and link checks over the docs, type-checks, and runs the tests. `tests/platform/` tests the server modules against real stores in temporary directories. `scripts/e2e.mjs` and `scripts/e2e-docs.mjs` run the image behind Traefik. [STATUS.md](../STATUS.md) says how to run each one.
