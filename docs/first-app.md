# Your first app

In this walkthrough you create the starter app, run it on your machine, deploy it to your Nook server, look inside the deployed app, and deploy a change.

`scripts/e2e-docs.mjs` runs the commands on this page against a fresh server and compares their output with what the page shows. The server in the examples is `https://nook.example.test`, and apps get addresses like `https://notes-nook.example.test`. Your server's names differ.

## Before you start

You need the `nook` CLI, signed in to your server. [Self-hosting](self-hosting.md#install-the-cli-on-your-own-machine) shows how to install it and sign it in. Check it:

<!-- check: laptop -->
```sh
nook auth status
```

```text
Authenticated for https://nook.example.test as owner.
```

In CI, or on a machine where you cannot open a browser, use a token instead of a sign-in. [The CLI reference](cli.md#credentials-and-server-selection) says how.

## Create the app

`nook new` writes the starter into a new directory. It also creates a git repository when `git` is installed.

<!-- check: laptop -->
```sh
nook new notes
```

```text
Created Nook app at <directory>/notes
...
```

The app has three parts. `server/index.ts` holds the database tables and the server functions. `client/index.tsx` holds the page. `shared/` holds code that both use. `AGENTS.md` tells a coding agent how to work on the app, and [the app API reference](app-api.md) has the details.

## Run it on your machine

Start the local server from the app directory and leave it running. It rebuilds when you save a file.

<!-- check: laptop background -->
```sh
cd notes
nook dev
```

```text
Nook app running at http://127.0.0.1:3000
...
```

Open `http://127.0.0.1:3000` in a browser to use the todo list. The starter also has an HTTP endpoint. Call it from another terminal:

<!-- check: laptop -->
```sh
curl -s http://127.0.0.1:3000/api/status
```

```text
ok
```

`nook dev` keeps data in memory, so todos and uploaded files are gone when it stops.

## Deploy it

Run `nook deploy` from the app directory, in another terminal.

<!-- check: laptop -->
```sh
nook deploy
```

```text
Created app.

App:        https://notes-nook.example.test
Updated:    <time>
Inspect:    nook inspect <app-id>
```

The app name `notes` became the `{app}` part of the address. If another app already has that name, the server adds a number, as in `notes-2`. The CLI wrote the app id to `nook.json`. Commit that file: the next `nook deploy` from a checkout with it updates the same app instead of creating a new one.

<!-- check: laptop -->
```sh
cat nook.json
```

```text
{
  "appId": "<app-id>"
}
```

The deployed app answers on its own address:

<!-- check: laptop -->
```sh
curl -s https://notes-nook.example.test/api/status
```

```text
ok
```

## Look inside the deployed app

Only an owner's credential can read a deployed app's description, logs and data. Pass the app id that `nook deploy` printed.

<!-- check: laptop -->
```sh
nook inspect <app-id>
```

```text
App id:   <app-id>
URL:      https://notes-nook.example.test
...
Queries:  todos
Mutations: addTodo
Endpoints: GET /api/status -> status
...
```

`nook db dump` prints every table with its rows. The new app has no todos yet:

<!-- check: laptop -->
```sh
nook db dump <app-id>
```

```text
...
  "tables": {
    "todos": []
  },
  "truncated": false
}
```

`nook logs <app-id>` prints what the app's handlers wrote with `ctx.log`. The web console shows the same logs, data and files.

## Deploy a change

Change what the status endpoint answers, then deploy again. `nook dev` picks up the change too. The first command makes the change with `perl`, which macOS and most Linux systems include. You can make it in your editor instead: in `server/index.ts`, replace `text("ok")` with `text("notes is up")`.

<!-- check: laptop -->
```sh
perl -pi -e 's/text\("ok"\)/text("notes is up")/' server/index.ts
nook deploy
```

```text
Updated app.

App:        https://notes-nook.example.test
Updated:    <time>
Inspect:    nook inspect <app-id>
```

<!-- check: laptop -->
```sh
curl -s https://notes-nook.example.test/api/status
```

```text
notes is up
```

Browsers that have the app open reload it after a deploy. Data stays: a deploy changes the code, not the rows. A deploy that would delete a table with rows in it stops and asks you to confirm with `--delete-table`. [The CLI reference](cli.md#deploy) explains it.

## Next steps

- Build your own app on the starter: [App API](app-api.md).
- Every command and flag: [CLI](cli.md).
- Give a server secret to your app, or call another service: [Server environment](app-api.md#server-environment).
