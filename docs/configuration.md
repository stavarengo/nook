# Configuration reference

Every setting Nook reads, where it is read, its default, and what it does. The server reads its settings from the environment when `nook serve` starts. A missing or malformed setting stops the start with a message that names the variable. No default points at a real domain.

In a checkout, `scripts/check-settings.mjs` fails `pnpm check` when the code reads a setting this page does not list, or when a page names one that nothing reads.

## Server settings

`nook serve` reads these. `nook serve --help` prints a summary.

| Variable | Default | Meaning |
|---|---|---|
| `NOOK_PUBLIC_URL` | required | The public origin of the console, for example `https://nook.example.test`. It must be a bare `https` origin: no path, query, fragment or credentials. The server speaks plain HTTP itself and expects a proxy in front that terminates TLS. |
| `NOOK_APP_URL_TEMPLATE` | required | The origin of every app, with `{app}` in the first label of the host name, for example `https://{app}-nook.example.test`. `{app}` must appear exactly once. Start-up refuses a template that can produce one of the platform origins. [Operations](operations.md#hostnames-and-certificates) explains why addresses are a pattern. |
| `NOOK_DATA_DIR` | `/data` | The data directory. The server locks it, so a second server on the same directory refuses to start. |
| `NOOK_PORT` | `8080` | The port the server listens on, from 0 through 65535. 0 asks the operating system for a free port. |
| `NOOK_CONTROL_API_URL` | `NOOK_PUBLIC_URL` | The origin where the server accepts control API requests (`/v1/...`). Set `NOOK_API` on a CLI machine to select that origin. Leave `NOOK_CONTROL_API_URL` unset with `compose.yml`, whose Traefik labels route only `NOOK_PLATFORM_HOST`. |
| `NOOK_SIGN_IN_URL` | `NOOK_PUBLIC_URL` | The origin of the sign-in pages and endpoints (`/authorize`, `/token`, `/revoke`, `/session/check`, `/.well-known/jwks.json`, `/sign-in`, `/cli/approve`). Leave it unset with `compose.yml`, for the same reason. |
| `NOOK_TRUSTED_PROXY` | `false` | `true` makes the server take a request's client address from the last entry of its `X-Forwarded-For` header instead of from the connection. It uses that address for rate limits and the request log, and for nothing else. Set it only when exactly one proxy that appends to `X-Forwarded-For` sits in front and the server's port is reachable only through that proxy. `compose.yml` sets it to `true`. [Security](security.md#what-the-server-does-defend) says why that is safe there and what goes wrong elsewhere. |
| `NOOK_ALLOW_GUEST_UPLOADS` | `false` | `true` lets a visitor who has not signed in upload files to an app. Off, an upload needs a signed-in person. |
| `NOOK_ALLOW_LOOPBACK_CLIENTS` | `false` | `true` lets pages on `http://localhost`, `http://127.0.0.1` and other loopback origins sign people in on this server, for `nook dev` on a laptop. Off, the sign-in service refuses them. Leave it off unless you develop against this server: while it is on, any program on a signed-in person's machine that listens on a loopback port can receive that person's identity. |
| `NOOK_WATCHDOG_MS` | `60000` | How long app code may hold the server's main thread, in milliseconds, at least 1000. Past it, the server writes the app and the handler to standard error and to the app's log, and exits with code 70 so Docker restarts it. |

`true` and `1` turn a `true`-or-`false` setting on. `false`, `0` and an empty value turn it off. Anything else stops the start.

## Limits

Each limit is a whole number of at least 1. The defaults suit a personal server.

| Variable | Default | Meaning |
|---|---|---|
| `NOOK_LIMIT_ARTIFACT_BYTES` | 16777216 (16 MiB) | The largest app artifact a deploy may send. The deploy request may be twice this plus 1 MiB, because the client bundle travels next to the artifact. |
| `NOOK_LIMIT_FILE_BYTES` | 26214400 (25 MiB) | The largest single file an app may store. |
| `NOOK_LIMIT_STORAGE_BYTES_PER_OWNER` | 10737418240 (10 GiB) | The total size of the files stored by all apps of one owner. |
| `NOOK_LIMIT_APP_ROWS` | 1000000 | The most rows one app's database may hold. |
| `NOOK_LIMIT_APP_BYTES` | 1073741824 (1 GiB) | The most bytes one app's database may hold. |
| `NOOK_LIMIT_TRANSACTION_MS` | 5000 | How long one database write transaction of an app may run, in milliseconds. |
| `NOOK_LIMIT_REQUEST_BODY_BYTES` | 65536 (64 KiB) | The largest request body the platform accepts on its own routes: the console, sign-in and the control API, except deploys. Requests to apps have their own limits, listed in [App API](app-api.md#limits). |
| `NOOK_LIMIT_ACTION_WORKERS` | 8 | The most actions that may run at once on the whole server, across all apps. Each runs in its own process. Past it, the server refuses a new action with an error that says to try again shortly. |
| `NOOK_LIMIT_CONNECTIONS` | 1000 | The most WebSocket connections open at once on the whole server, across all apps. Every open app page holds one. Past it, the server answers a new one with 429. |
| `NOOK_LIMIT_CONNECTIONS_PER_ADDRESS` | 100 | The most WebSocket connections open at once from one client address, across all apps. It counts by the address `NOOK_TRUSTED_PROXY` describes, so without that setting every client shares one count. |
| `NOOK_LIMIT_SUBSCRIPTIONS_PER_CONNECTION` | 128 | The most queries one app page keeps open on its connection. Every write runs each open query again. Past it, the page gets an error for the new query. |

## First start

The server reads these only to create the first owner account, and only while no owner exists. It removes them from its own environment after reading, so app code never sees them. While they are set, every start checks them, even once an owner exists, and refuses to start when they are invalid.

| Variable | Meaning |
|---|---|
| `NOOK_OWNER_LOGIN` | The login of the first owner: 1 to 63 lowercase letters, digits, dots, dashes or underscores, starting with a letter or digit. |
| `NOOK_OWNER_PASSWORD` | The owner's password: at least 12 characters and at most 1024 bytes. |
| `NOOK_OWNER_PASSWORD_FILE` | A file that holds the password instead. Set only one of `NOOK_OWNER_PASSWORD` and `NOOK_OWNER_PASSWORD_FILE`. A final newline in the file is ignored. |

If no owner exists and these are unset, the server does not start. You can create the owner with `nook admin account create` instead. [Operations](operations.md#accounts) shows how.

## Docker Compose settings

`compose.yml` reads these from the `.env` file beside it. The release includes `.env.example` with example values.

| Variable | Default | Meaning |
|---|---|---|
| `NOOK_IMAGE` | required | The server image Compose runs. Setup writes the exact release tag to `.env`. A major.minor tag follows patch releases and `latest` follows every release. [Upgrades](operations.md#upgrades) explains when to change the tag and back up the data. |
| `NOOK_PLATFORM_HOST` | required | The host of `NOOK_PUBLIC_URL`, used in the Traefik rule `Host(...)`. |
| `NOOK_APP_HOST_REGEX` | required | A Traefik `HostRegexp` that matches every app host and nothing on the platform host. For the template `https://{app}-nook.example.test` it is `^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?-nook\.example\.test$`. |
| `TRAEFIK_NETWORK` | `proxy` | The external Docker network that Traefik watches. The container joins it. |
| `TRAEFIK_HTTPS_ENTRYPOINT` | `websecure` | The Traefik entrypoint of both routers. |
| `NOOK_OWNER_PASSWORD_HOST_FILE` | `./owner-password.txt` | The file on the host that Docker Compose mounts as the secret `/run/secrets/nook_owner_password`. It must exist on every start, even when it is empty. |

`compose.yml` also passes `NOOK_PUBLIC_URL`, `NOOK_APP_URL_TEMPLATE`, `NOOK_PORT`, `NOOK_CONTROL_API_URL`, `NOOK_SIGN_IN_URL`, `NOOK_ALLOW_GUEST_UPLOADS`, `NOOK_ALLOW_LOOPBACK_CLIENTS`, every `NOOK_LIMIT_*` setting, `NOOK_WATCHDOG_MS`, `NOOK_OWNER_LOGIN` and `NOOK_OWNER_PASSWORD_FILE` through to the server. It sets `NOOK_DATA_DIR=/data` on the volume `nook_data`, and `NOOK_TRUSTED_PROXY=true`.

## Local stack settings

These settings are for contributors running stack checks from a repository checkout. In the checkout, `deploy/compose.local.yml` adds a test Traefik for `scripts/e2e.mjs` and `scripts/e2e-docs.mjs`. The test settings are in `deploy/.env.local.example`.

| Variable | Default | Meaning |
|---|---|---|
| `COMPOSE_PROJECT_NAME` | `nook-e2e` | The Docker Compose project. The proxy network is named `<project>_proxy`. |
| `NOOK_BIND_ADDR` | `127.0.0.1` | The address where the local Traefik publishes its ports. |
| `NOOK_HTTP_PORT` | `80` | The local Traefik's HTTP port, which redirects to HTTPS. |
| `NOOK_HTTPS_PORT` | `443` | The local Traefik's HTTPS port. |
| `NOOK_TLS_CERT_FILE` | required | The certificate chain on the host, for both the platform host and the app hosts. |
| `NOOK_TLS_KEY_FILE` | required | The private key of that certificate. |
| `NOOK_TLS_CA_FILE` | required by the scripts | The certificate of the authority that signed it. The scripts trust only this authority. |
| `NOOK_OWNER_PASSWORD_SECRET` | required | The first owner's password. The local stack hands it to the server as the secret, in place of `NOOK_OWNER_PASSWORD_HOST_FILE`. |
| `NOOK_E2E_ENV_FILE` | `tmp/e2e.env` | The env file the scripts read when `--env-file` is not given. |

## CLI settings

The `nook` CLI reads these on the machine where you run it.

| Variable | Meaning |
|---|---|
| `NOOK_API` | The control API origin the CLI uses when you omit `--api`, for example `https://nook.example.test`. Set it on the machine running the CLI. Without either, the CLI uses the one server it holds a sign-in for. |
| `NOOK_TOKEN` | A token to send instead of the saved sign-in. The CLI sends it only to the server named by `NOOK_TOKEN_API`, or by `NOOK_API` when `NOOK_TOKEN_API` is unset. |
| `NOOK_TOKEN_API` | The server the token in `NOOK_TOKEN` belongs to. |
| `NOOK_AUTH_BASE_URL` | The sign-in origin that `nook dev` gives to the app's page, for example `https://nook.example.test`. Unset, sign-in in `nook dev` answers that it is not configured, and guests still work. The server refuses sign-in from the page `nook dev` serves on a loopback address, such as `http://127.0.0.1:3000`, unless it runs with `NOOK_ALLOW_LOOPBACK_CLIENTS=true`. |
| `NOOK_DEBUG` | When set, a failing command prints the full error with its stack trace. |
| `NODE_EXTRA_CA_CERTS` | Not a Nook setting: Node.js reads it. Set it to your certificate authority's certificate when your server's certificate comes from a private authority. |

An app's own server environment is not set here. It comes from the app's `.env.nook.server` file: see [Server environment](app-api.md#server-environment).
