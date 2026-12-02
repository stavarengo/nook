# CLI reference

Every command of `nook`, what it talks to, and what each flag does. `nook help` prints the same list in short form. [Self-hosting](self-hosting.md#install-the-cli-on-your-own-machine) shows how to install the CLI.

`scripts/check-cli-docs.mjs` fails `pnpm check` when a line of `nook help`, `nook admin --help` or `nook serve --help` is missing here, when a flag has no description here, or when a page shows a `nook` command that the help does not allow.

The `--version` flag prints the installed release number.

```sh
nook --version
```

## Where a command runs

- **Your machine.** `nook new`, `nook dev` and `nook build` work on files in the current directory and need no server.
- **The local dev server.** `nook inspect`, `nook db`, `nook logs` and `nook storage` read the server that `nook dev` runs when you give no app id. `--port` picks its port, 3000 by default. By default the dev server listens on `127.0.0.1`. Its inspection routes require no credential.
- **Your Nook server.** The same commands read a deployed app when you give an app id. You can also give the app's URL from inside an app directory whose `nook.json` names that app. `nook deploy`, `nook apps`, `nook token`, `nook domains` and `nook check-proxy` use the server. So do the commands for managing a CLI sign-in (`nook auth login`, `nook auth status` and `nook auth logout`). The guest commands `nook auth as` and `nook auth reset` work locally.

## Credentials and server selection

A command that talks to the server picks the server from, in order:

1. `--api <url>`.
2. `NOOK_API` in the CLI environment.
3. The one server the CLI holds a sign-in for. With sign-ins for several servers, pass `--api`.

It then sends, in order:

1. `NOOK_TOKEN`, but only to the server named by `NOOK_TOKEN_API`, or by `NOOK_API` when `NOOK_TOKEN_API` is unset. Otherwise the command stops before it sends anything.
2. The sign-in that `nook auth login` saved for that server in `~/.nook/credentials.json`.

For CI, create a token, then set `NOOK_API` and `NOOK_TOKEN` in the CI environment. Only owner accounts can deploy and hold tokens. [Configuration](configuration.md#cli-settings) lists the variables.

## Create and run apps

```text
nook new [name] [--template todo] [--no-git]
nook create [name] [--template todo] [--no-git]
nook init [--template todo] [--no-git]   # create the app in the current directory
nook dev [app-dir] [--port 3000] [--host 127.0.0.1]
nook build [app-dir] [--out .nook/artifacts/app.json] [--json]
nook run-many [app-dir] [--count 20] [--base-port 4000]
nook auth as <name>
nook auth reset
```

`nook new` creates the app in a new directory named after the app. Without a name it asks for one in an interactive terminal and fails in any other. `nook create` is the same command. `nook init` creates the app in the current directory. It accepts a directory that holds only hidden files, a README, a LICENSE, `AGENTS.md` or `CLAUDE.md`, and writes nothing when there are other files. If a README already exists, Nook puts the starter instructions and licence in `NOOK-STARTER.md`. Both write `AGENTS.md`, which tells a coding agent how to work on the app, and a `CLAUDE.md` that includes it.

| Flag | Meaning |
|---|---|
| `--template` | The starter. `todo` is the only one. |
| `--no-git` | Do not create a git repository. Without it, the CLI runs `git init` and makes a first commit, unless the directory is already inside a git repository. |

`nook dev` builds the app, serves it, and rebuilds when a file changes. It keeps data and uploaded files in memory, so they are gone when it stops. It reads `.env.nook.server` for `ctx.env`.

| Flag | Meaning |
|---|---|
| `--port` | The port, 3000 by default. 0 picks a free port. |
| `--host` | The address to listen on. If you bind a network interface, anyone who can reach it can inspect the app, including its database, logs and stored files, without a credential. Use `0.0.0.0` to listen on all IPv4 interfaces. |

`nook build` writes the artifact that `nook deploy` would send, without sending it. Both run the app's server code on your machine to read its schema, after the source checks pass, so build only apps you would run yourself.

| Flag | Meaning |
|---|---|
| `--out` | Where to write the artifact. The default is `.nook/artifacts/<directory name>.json`. |
| `--json` | Print the artifact path and hashes as JSON. Most commands that talk to a server take `--json` too, and then print the server's answer as JSON. |

`nook run-many` starts many dev servers of one app on consecutive ports, for testing several local users at once.

| Flag | Meaning |
|---|---|
| `--count` | How many servers to start, 20 by default. |
| `--base-port` | The port of the first one, 4000 by default. |

`nook auth as <name>` writes `.nook/auth.json` in the current directory. A `nook dev` started afterwards from that directory treats every request as the guest `guest:<name>`. `nook auth reset` clears it, so that each browser gets its own guest session again. These two commands touch only that file, never a server.

## Deploy

```text
nook deploy [app-dir] [--api <url>] [--delete-table TABLE=COUNT] [--json]
```

`nook deploy` builds the app and sends it to the server. Without a `nook.json` it creates an app and writes `nook.json` with the new app id. With one, it updates that app. The server answers once the new version is serving, and open browsers reload. The answer carries no limits: `nook inspect <app-id> --usage` shows the app's usage against them.

The app's server environment comes from `.env.nook.server`. When the file exists, the deploy replaces the stored environment with its contents, so an empty file clears it. When the file is missing, the server keeps the environment it has. [App API](app-api.md#server-environment) has the details.

| Flag | Meaning |
|---|---|
| `--api` | The server's URL, such as `https://nook.example.test`. See [Credentials and server selection](#credentials-and-server-selection). |
| `--delete-table` | Confirms that this deploy may delete a table and its rows, as `TABLE=COUNT` with the row count the server reported. Repeat it for each table. A deploy that removes a table holding rows stops without it. |

## Manage apps

```text
nook apps list [--api <url>] [--json]
nook apps archive <app-id> [--api <url>] [--json]
nook apps restore <app-id> [--api <url>] [--json]
nook apps terminate <app-id> --yes [--api <url>] [--json]
```

`nook apps list` prints each app's status, app id, name and URL.

`nook apps archive` stops an app from serving: its pages and API answer 503. `nook apps restore` brings it back. `nook apps terminate` stops it for good. A terminated app answers 410, cannot be updated or restored, and keeps its address. Archive and terminate both keep the app's data, files, server environment, stored versions and log. `nook admin purge` deletes them once the app is terminated.

| Flag | Meaning |
|---|---|
| `--yes` | Required to terminate. Without it, `nook apps terminate` only prints what it would do. |

## Sign in and tokens

```text
nook auth login [--api <url>] [--json]
nook auth status [--api <url>] [--json]
nook auth logout [--api <url>]
nook token create --name <name> [--personal] [--api <url>] [--json]
nook token list [--api <url>] [--json]
nook token revoke <token-id> [--api <url>]
```

`nook auth login` prints an approval address and a code, opens a browser when it can, and waits up to ten minutes. An owner signs in on that page, types the code and approves. The CLI then saves a sign-in that lasts 90 days. With `--json`, it prints the address and code to standard error, and once approved prints the account as JSON.

`nook auth status` says whether the CLI holds a working credential for the server and whose it is. `nook auth logout` revokes the saved sign-in on the server and deletes it from this machine. It never revokes `NOOK_TOKEN`.

`nook token create` creates a token and prints it once, alone on the last line. Without `--personal` it must run in an app directory, and the token is limited to that app: it can deploy, inspect and manage that one app, and cannot create apps or manage tokens. `nook token list` prints your active tokens, marks the one this CLI uses, and shows each token's app, last use and end. `nook token revoke` ends one.

| Flag | Meaning |
|---|---|
| `--name` | A name for the token, 1 to 64 characters. |
| `--personal` | Create a token for your whole account instead of one app. |

## Hostnames

```text
nook domains add <hostname> [--api <url>] [--json]
nook domains list [--api <url>] [--json]
nook domains remove <hostname> [--api <url>] [--json]
```

Run these in the app directory: they act on the app in `nook.json`. An extra hostname must fit the server's app address pattern, so it is another name in the `{app}` place, such as `todo-nook.example.test` for an app at `notes-nook.example.test`. Hostnames outside the pattern are refused. `nook domains remove` cannot remove the app's own address.

## Look inside an app

```text
nook inspect [app-id-or-url] [--port 3000] [--api <url>] [--usage] [--json]
nook db list [app-id-or-url] [--port 3000]
nook db dump [app-id-or-url] [--port 3000]
nook db export [app-id-or-url] [--port 3000] [--out <file>]
nook logs [app-id-or-url] [--port 3000]
nook storage list [app-id-or-url] [--prefix <key-prefix>] [--port 3000] [--json]
nook storage get <key> [app-id-or-url] [--out <file>] [--port 3000] [--json]
nook storage put <file> [app-id-or-url] [--public] [--content-type <type>] [--port 3000] [--json]
nook storage delete <key> [app-id-or-url] [--port 3000] [--json]
```

Each of these reads the local dev server without a target, and a deployed app with an app id. On a server they need an owner's credential for the app.

- `nook inspect` prints the app's address, version, indexes, queries, mutations, endpoints and browser tools.
- `nook db list` prints each table's row count and the state of each index.
- `nook db dump` prints every table with its rows, as JSON.
- `nook db export` writes all rows to a JSON file. It reads the tables page by page, so rows written during the export may be missing or included. It is not a point-in-time copy.
- `nook logs` prints the newest 100 entries the app wrote with `ctx.log`. A server keeps each app's log on disk across restarts. `nook dev` keeps it in memory.
- `nook storage list`, `get` and `delete` list, download and delete the files the app stored.
- `nook storage put` uploads a file. It works against `nook dev` only. A server stores files only through the app, from a signed-in user or a guest session.

| Flag | Meaning |
|---|---|
| `--port` | The local dev server's port, 3000 by default. |
| `--usage` | Print the app's stored rows and bytes against the server's limits, and the requests and mutations counted today since the app last started. Nothing limits requests or mutations per day. |
| `--out` | The file to write. `nook db export` and `nook storage get` take it. |
| `--prefix` | List only keys that start with this text, such as `public/`. |
| `--public` | Store the upload at a public key, readable by anyone with its URL. |
| `--content-type` | The upload's media type. The default comes from the file extension. |

## Documentation

```text
nook docs [page]   # print a documentation page; with no page, list them
```

The pages ship inside the CLI package, so `nook docs app-api` works without a checkout of the repository. `nook docs` lists the pages and the directory that holds them.

## Check your proxy

```text
nook check-proxy [--api <url>] [--json]
```

`nook check-proxy` reads the response headers the server sends on its own address and on an app address, over HTTP/2 and HTTP/1.1, and exits with status 1 when one of them does not arrive as the server sent it. It sends no credential. [Self-hosting](self-hosting.md#check-what-your-proxy-passes-through) lists the headers and what breaks without them.

## Server commands

These run on the server, inside its container: `docker compose exec nook nook admin account list`.

```text
nook serve   # run the server; nook serve --help lists its settings
nook admin <command>   # accounts, tokens, backups and purges; nook admin --help lists the commands
```

`nook serve` runs the server until it receives `SIGTERM` or `SIGINT`. It takes no arguments: [Configuration](configuration.md) lists its settings.

`nook admin` works on the data directory directly, also while the server runs. It is the way to recover an account, and it needs no password.

```text
nook admin <command> [--data-dir <dir>]
nook admin account create --login <login> --role owner|member [--email <email>] (--password-file <file> | --password-stdin) [--json]
nook admin account list [--json]
nook admin account reset-password --login <login> (--password-file <file> | --password-stdin)
nook admin token create --login <login> --name <name> (--personal | --app <app-id-or-slug>) [--expires-in-days <days>] [--json]
nook admin token list [--login <login>] [--json]
nook admin token revoke <token-id>
nook admin backup --to <new-dir> [--json]
nook admin restore --from <backup-dir> [--json]
nook admin purge <app-id-or-slug> [--json]
```

| Flag | Meaning |
|---|---|
| `--data-dir` | The data directory. Every `nook admin` command takes it. The default is `NOOK_DATA_DIR`, then `/data`. |
| `--login` | The account's login. |
| `--role` | An `owner` deploys and manages apps. A `member` can sign in to apps and manage their own account on the console's **You** page. |
| `--email` | An email address that apps can see when the person signs in. |
| `--password-file` | Read the password from this file. A password is never taken as an argument. |
| `--password-stdin` | Read the password from standard input. |
| `--personal` | Give the token access to the whole account. Choose either `--personal` or `--app`. |
| `--app` | Limit the token to one app, by its app id or its name in the address. |
| `--expires-in-days` | End the token after this many days. Without it, the token lasts until it is revoked. |
| `--to` | A new or empty directory outside the data directory, for the backup. |
| `--from` | The directory of a backup that `nook admin backup` made. |

`nook admin account reset-password` signs the account out of every browser, app and CLI sign-in, then lists the tokens that still work.

`nook admin backup` can run while the server is running. Each database snapshot is consistent on its own. To capture the databases and files at one point in time, stop the server before running the backup and keep it stopped until the backup finishes. Give `nook admin restore` a new or empty data directory. If it fails, leave that directory for inspection and retry in a fresh one. `nook admin purge` deletes what a terminated app left behind, a minute or more after the termination. [Operations](operations.md#backups) shows how to run them with Docker Compose.
