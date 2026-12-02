# Security policy

## Supported versions

Security fixes land on `main`. To install a fix, choose a [release](https://github.com/stavarengo/nook/releases) that includes it and follow [Upgrades](docs/operations.md#upgrades).

## Report a vulnerability

Do not open a public issue for a security problem. Report it privately on GitHub instead. Open the repository's **Security** tab and choose **Report a vulnerability**, or go straight to <https://github.com/stavarengo/nook/security/advisories/new>. The report stays private. GitHub shows it only to you, to the people who administer the repository, and to anyone they add to the report to work on a fix.

If the button is not there, open an issue that asks for a private way to report, and leave every detail of the problem out of it.

## What to include

- The release version or commit of Nook you tested.
- What an attacker can do, and what they need first: an account, an owner's token, a deployed app, or a place on the network.
- Steps or a script that show it against a server you run yourself. Do not test against servers other people run.
- How the server and the proxy in front of it were set up, when that matters.

## What happens next

One person maintains Nook. You get an answer in the report's thread on GitHub, and the discussion of a fix stays there until the fix is on `main`. Say in the report whether you want credit when the problem becomes public.

## Before you report

[What this server protects against](docs/security.md) describes what Nook defends and what it does not. Some things that look like vulnerabilities are how this server works: deployed app code is trusted, so an app that reads another app's data or the server's signing key is not a bug. The limits under "What it does not defend" are known. A way around a protection that page describes is a vulnerability, and so is any way to do more than the page says is possible.
