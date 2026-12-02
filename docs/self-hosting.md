# Self-host Nook behind Traefik

Run the Nook server image behind your Traefik, which terminates TLS. You will create the first owner account on the server, then sign in with the CLI from your own machine. All data lives in one Docker volume. At run time the server needs no outside service.

## Before you start

You need:

- A Linux host with Docker Engine and Docker Compose v2.
- Traefik v3 on that host, with its Docker provider, an HTTPS entrypoint (`websecure` by default), and an external Docker network that it watches (`proxy` by default). It must pass the server's security headers through unchanged, so keep header middlewares off that entrypoint and off Nook's routers. [Check what your proxy passes through](#check-what-your-proxy-passes-through) shows how to test it.
- Two DNS names that point at the host. One is for the platform, such as `nook.example.test`. The other is a wildcard for apps, such as `*.example.test`.
- A TLS certificate in Traefik that covers both names. Read [why app addresses are a pattern](operations.md#hostnames-and-certificates) before you choose them.
- On the server host, curl, tar, Python 3 and OpenSSL for setup.
- On the machine where you write apps, Node.js 22.18 or newer with npm. This can be your laptop.

The examples use `nook.example.test` for the platform and `https://{app}-nook.example.test` for apps. Replace them with your own names everywhere.

## Configure the stack

On the server host, create a directory for this stack. Keep it for upgrades and backups. Compose uses its name to identify the stack and its data volume.

<!-- check: server -->
```sh
mkdir nook-server
cd nook-server
```

The release tarball includes the Compose file, example settings and backup and restore commands. Download and extract those four files here. For a specific release, copy the versioned tarball URL from [Releases](https://github.com/stavarengo/nook/releases) and use it in place of the latest URL.

<!-- check: server -->
```sh
curl -fL https://github.com/stavarengo/nook/releases/latest/download/nook.tgz -o nook.tgz
tar -xzf nook.tgz --strip-components=2 package/deploy/compose.yml package/deploy/.env.example package/scripts/backup-volume package/scripts/restore-volume
```

Create the settings file and pin its image to the version inside the tarball. You can then remove the downloaded archive.

<!-- check: server configure -->
```sh
version=$(tar -xOf nook.tgz package/package.json | python3 -c 'import json, sys; print(json.load(sys.stdin)["version"])')
cp .env.example .env
printf 'NOOK_IMAGE=ghcr.io/stavarengo/nook:%s\n' "$version" >> .env
rm nook.tgz
```

Edit `.env`. Every value is described in [the configuration reference](configuration.md). The ones you must change are these:

| Setting | Example | What it is |
|---|---|---|
| `NOOK_PUBLIC_URL` | `https://nook.example.test` | The address of the console, the API and the sign-in pages. |
| `NOOK_APP_URL_TEMPLATE` | `https://{app}-nook.example.test` | The address of every app. Nook puts the app name where `{app}` is. |
| `NOOK_PLATFORM_HOST` | `nook.example.test` | The host of `NOOK_PUBLIC_URL`, for the Traefik router. |
| `NOOK_APP_HOST_REGEX` | `^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?-nook\.example\.test$` | A regular expression that matches every app host, for the Traefik router. |
| `TRAEFIK_NETWORK` | `proxy` | The external Docker network that Traefik watches. |
| `TRAEFIK_HTTPS_ENTRYPOINT` | `websecure` | Traefik's HTTPS entrypoint. |
| `NOOK_OWNER_LOGIN` | `owner` | The login of the first owner account. |

Put the first owner's password in `owner-password.txt`. These two commands create the file so that only you can read it, and write a random password of 32 characters into it without printing it:

<!-- check: server -->
```sh
install -m 600 /dev/null owner-password.txt
openssl rand -base64 24 > owner-password.txt
```

Open `owner-password.txt` and save the password in your password manager now. You sign in with it later, and a later step on this page empties the file. If you write a password of your own into the file instead, it needs at least 12 characters.

The container runs as user id 1000, which must be able to read the file, and nobody else should. If your own user id, which `id -u` prints, is not 1000, run `sudo chown 1000 owner-password.txt` once you have saved the password, and empty the file with `sudo` when this page later says to.

The password file stays on disk until you empty it in [Stop keeping the owner password on disk](#stop-keeping-the-owner-password-on-disk).

## Start the server

Pull the pinned image and start the server. The second command waits for its health check to pass. Using `:latest` would let a later pull and restart migrate your database before you take the backup described in [Upgrades](operations.md#upgrades).

<!-- check: server -->
```sh
docker compose pull nook
docker compose up -d --wait
```

Check the server through Traefik. `curl` retries quietly while Traefik picks up the new container, and exits with an error if it never answers.

<!-- check: server -->
```sh
curl -fs --retry 10 --retry-all-errors --retry-delay 1 https://nook.example.test/healthz
```

```text
{"status":"ok"}
```

The first start creates the owner account from `NOOK_OWNER_LOGIN` and the password file. The log says so:

<!-- check: server -->
```sh
docker compose logs nook | grep 'created the first owner'
```

```text
nook-1  | {"time":"<time>","level":"info","msg":"created the first owner","login":"owner"}
```

If the container stops instead, `docker compose logs nook` shows why. A setting that is missing or malformed stops the start with a message that names the variable.

## Stop keeping the owner password on disk

The server reads the owner settings only while no owner exists. It still checks them on every start, so do not leave them set with a short or empty password. Remove the two settings from `.env`, then empty the password file. The commands below do both, so check first that you saved the password. The account keeps it, and the file will not. Keep the file itself, because `compose.yml` mounts it and Docker Compose refuses to start without it. Docker Compose then recreates the container, because its settings changed.

<!-- check: server -->
```sh
sed -i -e '/^NOOK_OWNER_LOGIN=/d' -e '/^NOOK_OWNER_PASSWORD_FILE=/d' .env
: > owner-password.txt
docker compose up -d --wait
curl -fs --retry 10 --retry-all-errors --retry-delay 1 https://nook.example.test/healthz
```

```text
...
 Container <container> Recreated
...
 Container <container> Healthy
{"status":"ok"}
```

## Sign in to the console

Open your platform address in a browser (`https://nook.example.test` in this guide). Sign in with the owner login and the password you saved. The console lists your apps with their logs, data and files, and lets you add members, create tokens and change your password. [Operations](operations.md#the-web-console) lists what it cannot do yet.

## Install the CLI on your own machine

On the machine where you write apps, install the GitHub release with npm. Run the same command again when you want to update the CLI.

<!-- check: laptop -->
```sh
npm install -g https://github.com/stavarengo/nook/releases/latest/download/nook.tgz
nook --version
```

```text
...
<version>
```

Keep the GitHub URL in the install command because the npm registry name `nook` belongs to an unrelated package.

On Node.js 22, the CLI may also print a warning about experimental SQLite support. If npm reports `EACCES` while writing to its global directory on Linux or macOS, add `export npm_config_prefix="$HOME/.local"` and `export PATH="$HOME/.local/bin:$PATH"` to your shell startup file, open a new terminal and repeat the install.

If you already use pnpm, you can pass the same URL to `pnpm add -g`. If pnpm says its global bin directory is missing from `PATH`, run `pnpm setup` and open a new terminal before installing.

To pin the CLI, choose a release from [Releases](https://github.com/stavarengo/nook/releases) and substitute its version number for `<version>`, without the leading `v`.

<!-- check: laptop -->
```sh
version='<version>'
npm install -g "https://github.com/stavarengo/nook/releases/download/v${version}/nook-${version}.tgz"
nook --version
```

```text
...
<version>
```

The documentation comes with the package. `nook docs` lists the pages, and `nook docs <page>` prints one, so an agent that works on an app can read them without a checkout:

<!-- check: laptop -->
```sh
nook docs
```

```text
Nook documentation. Print a page with nook docs <page>.

  app-api        App API reference
...
  self-hosting   Self-host Nook behind Traefik

The same pages as files: <package-directory>/docs
```

If your certificate comes from a private certificate authority, Node.js does not trust it until you name the authority's certificate:

<!-- check: skip The check sets NODE_EXTRA_CA_CERTS when it creates the laptop container. -->
```sh
export NODE_EXTRA_CA_CERTS=/path/to/your-ca.crt
```

## Check what your proxy passes through

Nook protects its pages and the files people upload with response headers. A proxy that removes or rewrites one of them takes that protection away, and nothing on the page shows it. Check that they arrive as Nook sends them, now and after every change to your proxy:

<!-- check: laptop -->
```sh
nook check-proxy --api https://nook.example.test
```

```text
ok    https://nook.example.test over HTTP/2: 6 headers as sent
ok    https://nook.example.test over HTTP/1.1: 6 headers as sent
ok    https://proxy-check-nook.example.test over HTTP/2: 4 headers as sent
ok    https://proxy-check-nook.example.test over HTTP/1.1: 4 headers as sent
Every header arrived as Nook sent it.
```

The command reads `/__nook/proxy-check` on the platform address and on the app address `proxy-check`, which answers without an app of that name. It sends no credential. When a header is missing or changed, it prints what arrived next to what Nook sent, and exits with status 1:

```text
FAIL  https://nook.example.test over HTTP/2
        content-security-policy: missing. Nook sent "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
        x-frame-options: missing. Nook sent "DENY"
```

| Header | What goes wrong when the proxy removes or changes it |
|---|---|
| `Content-Security-Policy` | The console and sign-in pages lose their limits on scripts, forms and framing. An uploaded file a browser renders runs its script on the app's address. A replacement such as `default-src 'self'` also breaks apps, whose pages start with an inline script and styles. |
| `X-Frame-Options` | Another site can show the console or a sign-in page in a frame and trick a signed-in owner into clicking. |
| `X-Content-Type-Options` | The browser guesses a file's type from its bytes and can run an upload as a page. |
| `Content-Disposition` | An uploaded SVG or XML file opens as a page on the app's address, where its script can read the app's data and act as the signed-in person. |
| `Referrer-Policy` | A looser policy sends the full address of a page, path and query included, to other sites. A stricter one on the sign-in pages makes the browser send their forms without an origin, and sign-in fails. |
| `Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy` | Another site can keep a handle on a console window or load the console's responses. |

Headers the proxy adds are fine, and so is a stronger `Strict-Transport-Security`. Traefik's `headers` middleware replaces a header the server sent whenever it sets the same one, through `contentSecurityPolicy`, `frameDeny` or `customResponseHeaders`, and a router's own middlewares cannot undo one on the entrypoint. Over HTTP/2, which browsers use, a header value that holds a line break, such as one written as a folded YAML string in Traefik's configuration, is dropped entirely.

## Sign the CLI in

`nook auth login` prints an address and a code, then waits. It opens a browser when it can. Otherwise, open the address yourself. Sign in as the owner, type the code from the terminal, and choose **Approve**.

<!-- check: laptop approve-cli -->
```sh
nook auth login --api https://nook.example.test
```

```text
Unable to open a browser. Open this URL manually: https://nook.example.test/cli/approve
Type this code on that page: <code>
Waiting for approval...
Authenticated as owner.
```

The CLI saves the sign-in in `~/.nook/credentials.json` for 90 days. While it holds a sign-in for exactly one server, later commands use that server without `--api`.

<!-- check: laptop -->
```sh
nook auth status
```

```text
Authenticated for https://nook.example.test as owner.
```

## Give a coding agent access

The CLI includes a skill that teaches a coding agent to create, run, deploy and check apps on your server. The agent needs the `nook` CLI on its `PATH`, and `NOOK_API` and `NOOK_TOKEN` in its environment: your server's address, and a token. `nook token create` prints the token once. Give the agent the narrowest token that does the job:

- For work on an app that is already deployed, run `nook token create --name <name>` in that app's directory, the one that holds `nook.json`. The token is limited to that app. It can deploy, inspect, archive and terminate that one app. It cannot create apps, see your other apps, or create and revoke tokens.
- Only an agent that must create new apps needs a token for your whole account: `nook token create --name <name> --personal`. That token can also deploy, archive and terminate every app you own, and create and revoke tokens, so hand it only to an agent you trust with all of that.

After installing the CLI with npm, copy its skill to the directory your agent reads. For an agent that uses `~/.agents/skills`, run:

<!-- check: laptop -->
```sh
mkdir -p "$HOME/.agents/skills"
cp -R "$(npm root -g)/nook/skills/nook" "$HOME/.agents/skills/"
```

For an agent without skill support, give it the text of the copied `SKILL.md` as instructions.

## Next steps

- Build and deploy an app: [Your first app](first-app.md).
- Add people, create tokens, upgrade, and read the logs: [Operations](operations.md).
- Know what this server does and does not protect against: [Security](security.md).
