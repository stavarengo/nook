# Operate a Nook server

How to look after a running server: addresses and certificates, people and tokens, logs, restarts, data, and upgrades. [Self-hosting](self-hosting.md) sets the server up. [Security](security.md) says what it protects against.

Run the commands on the server host from the directory that holds `compose.yml` and `.env`, as in [Self-hosting](self-hosting.md). `docker compose exec nook <command>` runs a command inside the container.

## Hostnames and certificates

The server answers on two kinds of address:

- The platform: `NOOK_PUBLIC_URL`, such as `https://nook.example.test`. It serves the console, the control API at `/v1/...`, the sign-in pages and `/healthz`.
- The apps: `NOOK_APP_URL_TEMPLATE`, such as `https://{app}-nook.example.test`. The app called `notes` answers at `https://notes-nook.example.test`.

App addresses are a pattern, not a fixed list, because you create apps without touching DNS, Traefik or certificates. One DNS wildcard record and one wildcard certificate have to cover every app. A wildcard certificate covers exactly one label: `*.example.test` covers `notes-nook.example.test`, and does not cover `notes.nook.example.test`. That is why `{app}` must sit in the first label, next to a fixed part such as `-nook`, and why the server refuses a template that puts it anywhere else. The fixed part also keeps app addresses apart from the platform address. The server refuses a template that could produce the platform address.

`compose.yml` gives Traefik two routers to the container. `nook-platform` matches `Host(NOOK_PLATFORM_HOST)`, and `nook-apps` matches `HostRegexp(NOOK_APP_HOST_REGEX)`. Both set `tls=true` and name no certificate resolver, so Traefik serves a certificate it already holds for the name. That can be a certificate from its file provider, or its default certificate. If Traefik gets certificates from an ACME resolver instead, the app router needs a wildcard certificate, which ACME issues only through a DNS challenge.

The server itself speaks plain HTTP on `NOOK_PORT`, and `compose.yml` publishes no port. Only Traefik reaches it, over the Traefik network. The server routes each request by its `Host` header. A host that is neither the platform nor a known app gets a 404 from Nook.

An app can answer on more than one address: `nook domains add` gives it another name in the `{app}` place. A name from outside the pattern cannot be added.

## The web console

Open `NOOK_PUBLIC_URL` and sign in. The console shows:

- Each app with its address, status, deploy time, and usage against the limits. Archive, restore or terminate an app here.
- Each app's newest 100 log entries, its tables and rows, and its stored files, read-only.
- **Access**: the `nook auth login` command for this server, and your tokens. Create and revoke them here.
- **People**: everyone who can sign in. Add a member, or set a new password for a member.
- **You**: change your password, or sign out.

Members can sign in to the console too, and see only the **You** page.

The console cannot yet do these, so use the CLI or `nook admin`:

- Add an owner, or reset another owner's password: `nook admin`.
- Delete an account. No command does this yet.
- Delete a stored file: `nook storage delete`.

## Accounts

An account is an `owner` or a `member`. An owner deploys and manages apps, holds tokens, and uses the console. A member can sign in to the server's apps, and to the console, where they see only the **You** page. Every app on the server accepts every account, without asking the person to confirm.

Add a member from the console's **People** page, or with `nook admin`. `nook admin` never takes a password as an argument. Pass it on standard input with `-T`, which stops Docker from allocating a terminal:

<!-- check: skip Needs a password file that this check does not write. -->
```sh
docker compose exec -T nook nook admin account create --login alice --role member --email alice@example.test --password-stdin < alice-password.txt
```

Add another owner the same way, with `--role owner`. List the accounts:

<!-- check: server -->
```sh
docker compose exec nook nook admin account list
```

To reset a password, an owner uses the console for a member. For an owner, or when nobody can sign in, use `nook admin`. It works without any password:

<!-- check: skip It would end the CLI sign-in that later checks use. -->
```sh
docker compose exec -T nook nook admin account reset-password --login owner --password-stdin < new-password.txt
```

A reset, or a password change in the console, signs the account out of every browser, every app and the CLI, then lists the tokens that still work. Revoke any you did not create.

## Tokens

A token lets the CLI act for an owner without a browser, for example in CI. Create one with `nook token create`, on the console's **Access** page, or on the server:

<!-- check: server -->
```sh
docker compose exec nook nook admin token create --login owner --name ci --app notes --expires-in-days 90
```

`--app` limits the token to one app, and `--personal` gives it access to the whole account instead. One of the two is required. The token is shown once. The server stores only a hash of it. List and revoke tokens with `nook token list` and `nook token revoke`, or with `nook admin token list` and `nook admin token revoke`.

## Logs

The server writes one JSON object per line to standard output:

<!-- check: server -->
```sh
docker compose logs nook
```

Each request gets a line with `"msg":"request"`, its method, host, path, status, duration and a `requestId`. The same id is in the `x-request-id` response header, so you can find the line of a failed request. Errors carry the details, and clients see only a short message.

Each request line also carries `client`, the address the request came from. Behind Traefik that is the caller's address, read from `X-Forwarded-For` because `compose.yml` sets `NOOK_TRUSTED_PROXY=true`.

Each entry an app writes with `ctx.log` appears in this log as `"msg":"app log"` with the app's name. The server also writes it to the app's own log under `/data/logs/<app id>/`, which survives restarts. It keeps up to 30 days there, and at most five files of 1 MiB per app. `nook logs` and the console show the newest 100 entries. Docker keeps the standard output only until the container is removed.

The log of an archived app cannot be read through `nook logs`, because every request to an archived app answers 503. Its files stay on disk.

## Health, stops and restarts

- `GET /healthz` on the platform host answers `{"status":"ok"}` when the server can read its database. The image's Docker health check calls it every 10 seconds. While the health check is still starting, Traefik routes nothing to the container.
- `compose.yml` sets `restart: unless-stopped`, so Docker restarts the server when its process ends.
- App code runs on the server's main thread, so an endless loop in a handler stops every app and the console. A separate thread notices when the main thread has not answered for `NOOK_WATCHDOG_MS`, 60 seconds by default. It writes the app and the handler to standard error and to the app's log, and ends the server with exit code 70, so Docker restarts it. When the main thread does not stop within 5 seconds, the watchdog kills the process. That works only with an init process in the container: `compose.yml` sets `init: true`, and a bare `docker run` needs `--init`.
- Docker does not restart a container that is running but unhealthy for another reason. Restart it with `docker compose restart nook`.
- On `SIGTERM`, for example from `docker compose stop`, the server stops taking requests, gives running ones up to 8 seconds, then closes the databases cleanly. Docker's default grace period is 10 seconds.
- Only one server can use a data directory. A second one refuses to start.

A deploy has fixed steps, and a crash between two of them is repaired on the next start:

- When the new version was stored but not yet marked active, start-up activates it together with the server environment the deploy sent. When it cannot, start-up drops both, and the previous version keeps running with its previous environment.
- When the very first deploy of an app is interrupted, start-up removes the app, so a repeated `nook deploy` creates it again under the same name.

Each deploy of new code loads it next to the old, and the old code stays in memory until the server restarts, about 83 KiB per deploy for a 96 KB server bundle. A deploy of code the app already runs, such as one that only changes the server environment, reuses it. A server that sees many deploys grows. Restart it with `docker compose restart nook` when that matters.

## Data

Everything lives in the volume `nook_data`, mounted at `/data`:

| Path | What it holds |
|---|---|
| `platform.sqlite` | Accounts, apps, tokens, sign-in sessions, server environments, and the keys that sign identity tokens. |
| `databases/` | One SQLite database per app. |
| `files/` | Stored files. |
| `artifacts/` | Every deployed version of every app, by content hash. |
| `logs/` | Each app's log, by app id. |
| `snapshots/` | Copies of `platform.sqlite` taken before each format upgrade. |
| `nook.lock` | The lock that keeps a second server out. |

The signing keys live in `platform.sqlite`, so a restart signs nobody out. Keep the volume private: whoever holds a copy of it can sign in as anyone.

### Backups

The release includes two helpers, `backup-volume` and `restore-volume`. Both use Python 3 on the server host. For a point-in-time backup, run this from your Compose directory:

<!-- check: server backup-stopped -->
```sh
./backup-volume stopped nook-backup.tar
```

This stops the server, exports to a private file beside the archive, tests a full restore, replaces the archive and restarts the server. After `docker compose down`, it backs up the existing volume and leaves the server down. Allow space for both archives, an extracted copy and the validation volume. On export or validation failure the previous archive survives. Remove the printed temporary file with `rm -- PATH` once you have checked it. Restart with `docker compose up -d --wait nook` if needed. If only startup fails, the new archive is ready.

To keep serving during the backup, use:

<!-- check: server backup-live -->
```sh
./backup-volume live nook-backup.tar
```

Each live database snapshot is consistent, but a row can refer to a file the backup missed. Both forms copy `platform.sqlite` (accounts and signing keys) and files under `databases/`, `files/`, `artifacts/` and `logs/`. They omit unfinished uploads and deploys, SQLite side files, migration snapshots, the lock and other root entries. Keep the archive private and copy it off the host.

### Restore a backup

Use Python 3 and the server's Compose project and Docker context. On a fresh host, configure the stack and pull the matching image first. Allow room for the archive, its extracted contents and both volumes.

If you maintain a custom override, use a separate Compose directory with the same project name and your settings in its base file. Copy the helpers there and adjust the password-file path. Use that directory for every future Compose command, including upgrades. Starting from the old directory reattaches the old volume or creates an empty one.

**Prepare a new volume.** The configured image checks each file against the manifest and each database with SQLite. The server can keep running.

<!-- check: server restore-prepare -->
```sh
./restore-volume prepare nook-backup.tar
```

```text
Original volume: <original-volume>
Restoring into volume: <restored-volume>
...
Ready. Restore id: <restore-id>
```

Save the restore id and original volume name. `(none)` means this host has no original to undo or retire. Otherwise a stopped container holds the original read-only. Avoid `docker container prune` and `docker system prune` until retirement. A failed prepare leaves the printed destination for inspection. Correct the error and run prepare again for a fresh volume. Remove an abandoned destination with `docker volume rm NAME` only after verifying its name and contents.

**Switch to the restored data.** Substitute the printed restore id. Keep users off the server while you choose a copy. Writes stay on the volume that received them.

<!-- check: server restore-use -->
```sh
./restore-volume use <restore-id>
```

The command stops any existing server, selects the volume in `compose.override.yml` and starts Nook. Keep that file and `.nook-restore-<restore-id>.json` together. After interruption, repeat the command or use undo. If your proxy is down, start it too.

**Check the data before admitting writes.** Read a known row and compare a downloaded file. For [Your first app](first-app.md), check sign-in and the app address:

<!-- check: laptop restore-check -->
```sh
nook auth status &&
curl -fs --retry 10 --retry-all-errors --retry-delay 1 https://notes-nook.example.test/api/status
```

```text
Authenticated for https://nook.example.test as owner.
notes is up
```

**To go back**, reattach the original. Repeat after interruption. If pruning removed its reference container, the error names the volume and explains how to verify and reattach it manually.

<!-- check: server restore-undo -->
```sh
./restore-volume undo <restore-id>
```

**Retire the original only after checking the restored server.** Copy anything else you need from the original volume, including `snapshots/` and your own files. Give the exact original volume name. This permanently deletes it and requires a healthy server on the restored volume. If interrupted after the reference container disappears, inspect the surviving volume before deciding whether to remove it. Finish one recovery before switching to another.

<!-- check: server restore-retire -->
```sh
./restore-volume retire <restore-id> <original-volume>
```

## Upgrades

A newer Nook upgrades `platform.sqlite` when it starts, and an older one then refuses to start on it. The only way back to the older version is the backup you take before the upgrade.

Keep the full version tag in `NOOK_IMAGE` until you are ready to upgrade. With `:latest`, a pull can fetch a newer release and the next container start can migrate the database before you have a backup. An automatic image updater can do both unattended.

1. [Back up the data](#backups) and record the current server version with `docker compose exec nook nook --version`.
2. Save any local edits to `compose.yml` before replacing it. Choose the target release from [Releases](https://github.com/stavarengo/nook/releases). Its tarball URL is `https://github.com/stavarengo/nook/releases/download/v<version>/nook-<version>.tgz`. Substitute the release number without the leading `v` in both places. Use that URL in the download and extraction commands in [Configure the stack](self-hosting.md#configure-the-stack), in the same Compose directory. Remove `nook.tgz` once the files are extracted. Keep your existing `.env`, password file and any volume override. If you customized `compose.yml`, merge your changes into the new file.
3. Set `NOOK_IMAGE` in `.env` to `ghcr.io/stavarengo/nook:<version>`, replacing `<version>` with the release number without its leading `v`. Pull and restart:

<!-- check: server -->
```sh
docker compose pull nook
docker compose up -d --wait
docker compose exec nook nook --version
```

```text
...
<version>
```

The last command prints the running version. On start, Nook saves a copy of `platform.sqlite` in `/data/snapshots/` before it changes the database format.

To roll back, use the version recorded in step 1 in the tarball URL from step 2 and extract that release's files. Set `NOOK_IMAGE=ghcr.io/stavarengo/nook:<old-version>` in your existing `.env`, substituting the recorded version for `<old-version>`. Pull it with `docker compose pull nook`, then [restore the backup](#restore-a-backup) from step 1 before starting the older server.

On each machine where you write apps, repeat the [CLI install](self-hosting.md#install-the-cli-on-your-own-machine).

## Remove an app

`nook apps archive` stops an app until `nook apps restore`. `nook apps terminate <app-id> --yes` stops it for good. Both keep the app's data, files, server environment, versions and log on disk.

To delete what a terminated app left behind, run `nook admin purge` on the server, at least a minute after the termination, so that no request the app was still serving writes afterwards:

<!-- check: skip The app from Your first app is not terminated, so purge would refuse it. -->
```sh
docker compose exec nook nook admin purge notes
```

Purge deletes the app's database, stored files, deployed versions, log and server environment for good. The app's record stays, terminated, so its id and address are never given to another app.
