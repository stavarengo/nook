# Releasing Nook

A release is one pushed tag. Pushing `v<version>` starts the [Release workflow](.github/workflows/release.yml), which tests everything, then publishes the server image and the CLI package and creates the GitHub release. Nothing else is done by hand.

## Cut a release

1. Choose the version, as plain `major.minor.patch` without leading zeros, such as `0.2.0`. It must be newer than the latest published release: Nook does not release patches for older versions, and the workflow refuses such a version before it publishes anything. Pre-release versions such as `0.2.0-rc.1` are refused too.
2. Set it as `version` in `package.json`, the one place that holds it, and commit that on `main`.
3. Tag that commit and push the tag:

   ```sh
   git tag v0.2.0
   git push origin v0.2.0
   ```

4. Follow the run under Actions, or with `gh run watch`. A run takes about 10 minutes.

Do not move or delete the tag while its run is alive. The workflow compares the tag with the commit it built several times, the last one just before it creates the release, but a check followed by a write can always race with a push in between. What keeps a release's tag, image and assets from the same commit is that nobody moves the tag during a run; once the repository is public, the tag rule in [Going public](#going-public) limits who can.

A version is released once. Once its GitHub release is published, a run for the same tag stops at its first check and changes nothing. To ship a fix, raise the version and push a new tag.

## What a run does

The `Build and test` job has read access only. In order, it:

1. checks that the tag is `v` followed by the version in `package.json` and still points at the commit the run builds, that no release has the version yet, and that the version is newer than the latest published release;
2. runs `pnpm check`;
3. packs the CLI with `pnpm pack` and runs the package check on that very file, which refuses any file that git does not track, apart from the build output in `dist/`; then installs the package with `npm install -g` in a clean `node:22` container, checks that `nook --version` prints the version, reads a documentation page with `nook docs`, creates an app with `nook new` and checks that `nook build` writes its artifact;
4. builds the image for `linux/amd64` and `linux/arm64`, starts it on each platform until `/healthz` answers 200 with `{"status":"ok"}` and Docker reports it healthy, and checks on each platform that the image's `/app` holds the CLI package's files with the same bytes, permission bits and links, apart from `node_modules`;
5. keeps the package and the image as a workflow artifact for 2 days.

Only then does the `Publish` job run, with write access to the repository's releases and packages. Publish jobs run one at a time across all versions. A second one waits in a queue, which holds up to 100 waiting jobs; GitHub cancels any that arrive while it is full. A waiting job whose version has become too old fails its first check without writing anything. In order, the job:

1. checks the tag again, now that no other publisher is running;
2. pushes the tested image, byte for byte, as `ghcr.io/<owner>/<repo>:<version>`;
3. pulls the image back from the registry by digest for both platforms and starts the `linux/amd64` one;
4. checks the tag once more;
5. reads the version each of the tags `<major>.<minor>` and `latest` points at, refuses to move either one to an older version, and then moves both to the new image;
6. deletes any draft release an earlier run of this workflow left for the tag, checks the tag a last time, and creates the release: GitHub's CLI uploads the assets to a draft and publishes it as the latest release once they are all there.

The image name comes from the repository the workflow runs in, lower-cased: `ghcr.io/stavarengo/nook` for this repository. The release has three assets:

| Asset | What it is |
|---|---|
| `nook-<version>.tgz` | The CLI package, exactly as `pnpm pack` wrote it. |
| `nook.tgz` | The same bytes under a name that does not change, so `https://github.com/stavarengo/nook/releases/latest/download/nook.tgz` is always the newest CLI. |
| `SHA256SUMS` | The SHA-256 of both files. |

The release notes start with the install command and the image reference with its digest, followed by the notes GitHub generates from the merged pull requests.

Every release becomes the latest one: the release is marked Latest, and the image tags `latest` and `<major>.<minor>` move to it. Because an older version is refused, they never move backwards. Servers set up as [Self-hosting](docs/self-hosting.md) shows run the full version tag, since an upgrade changes the data and cannot be undone; the moving tags are for those who choose to follow releases.

Nothing goes to the npm registry. `package.json` keeps `"private": true` so that it never does.

## Check a release

Run these from an empty directory, signed in to `gh` and to `ghcr.io`, with the version you released:

```sh
gh release view v0.2.0 --repo stavarengo/nook
gh release download v0.2.0 --repo stavarengo/nook
sha256sum -c SHA256SUMS
docker run --rm -i node:22 sh -ec 'cat > /tmp/nook.tgz; npm install -g /tmp/nook.tgz; nook --version' < nook.tgz
docker pull ghcr.io/stavarengo/nook:0.2.0
```

`sha256sum -c` prints `OK` for both files, and the `docker run` line ends with the version. While the repository is private, the install URL in the release notes answers 404 to anyone not signed in; install from the downloaded file instead, with `npm install -g ./nook.tgz`. To start the image, follow [Self-hosting](docs/self-hosting.md).

## When a run fails

Open the run and find the job and step that failed. What exists afterwards depends on how far the `Publish` job got:

| The `Publish` job stopped | What exists |
|---|---|
| before "Push the image", or the job never ran | Nothing new. |
| in "Push the image" | Unknown until you look: the version's image tag may or may not exist. |
| after "Push the image" and before "Tag the image as MAJOR.MINOR and latest" | `ghcr.io/stavarengo/nook:<version>` exists and can be pulled. The other tags and the releases are unchanged. |
| in "Tag the image as MAJOR.MINOR and latest" | `<major>.<minor>` may already point at the new image while `latest` does not. If the step refused because a tag points at a newer version, neither tag moved. |
| in "Publish the release" | Both image tags point at the new image. A draft release may exist; it is never public. If the run was cancelled or lost GitHub's answer after GitHub accepted the release, the release can be published and complete although the run is red. |

Before re-running anything, look at the release and at all three image tags, signed in to `ghcr.io`:

```sh
gh release view v0.2.0 --repo stavarengo/nook --json isDraft,assets --jq '{isDraft, assets: [.assets[].name]}'
docker buildx imagetools inspect ghcr.io/stavarengo/nook:0.2.0 --format '{{json .Manifest.Digest}}'
docker buildx imagetools inspect ghcr.io/stavarengo/nook:0.2 --format '{{json .Manifest.Digest}}'
docker buildx imagetools inspect ghcr.io/stavarengo/nook:latest --format '{{json .Manifest.Digest}}'
```

If the release is published with its three assets and both moving tags have the version's digest, the release is complete and there is nothing to re-run; a re-run would stop at its first check anyway. Otherwise:

- **Re-run failed jobs** reuses the tested image and package, but only when `Build and test` succeeded and its artifact still exists, which is for 2 days. It pushes the same image again, with the same digest, moves the tags, deletes the draft this workflow left and publishes the release.
- **Re-run all jobs** builds and tests the same commit again. If it reaches the `Publish` job, it pushes the new build over the same image tag; the new build may have a different digest. Use it when the artifact has expired, or when `Build and test` failed for a reason outside the code, such as a network error.

GitHub can take minutes to list a new draft, so a draft may survive a quick re-run. Delete a draft by hand only when it is such a leftover: its tag is the version, it is still a draft after a successful run, and its author is `github-actions[bot]`. This lists the drafts with their tag and author:

```sh
gh api repos/stavarengo/nook/releases --jq '.[] | select(.draft) | [.id, .tag_name, .author.login] | @tsv'
```

**Moving the tag to a fixed commit.** Do it only when nothing has been pushed for the version. First stop the old run if it is still going, and wait until it has really stopped:

```sh
gh run cancel <run id> --repo stavarengo/nook
gh run view <run id> --repo stavarengo/nook --json status --jq .status
```

The second command must print `completed`. Then check that no image exists for the version: `docker buildx imagetools inspect ghcr.io/stavarengo/nook:0.2.0` must fail because the tag does not exist. Only then move the tag:

```sh
git tag -f v0.2.0
git push -f origin v0.2.0
```

The moved tag starts a new run. If an image for the version exists, someone may have pulled it, so ship the fix as a new version instead of moving the tag.

**"Push the image" is refused with a permission error.** A package named `ghcr.io/<owner>/<repo>` already existed and is not connected to this repository. GitHub's token can push only to a package whose settings, under Manage Actions access, give this repository the Write role. Add it there and re-run the failed job.

**"Tag the image as MAJOR.MINOR and latest" refused because a tag points at a newer version.** A newer version is partly published: its image tags moved, but its release was not created. Finish that newer version first with a re-run of its own run. The refused version is then older than the latest release, so it cannot be released; its version tag stays in the registry unused.

**A tag check failed.** Its message names the cause: the tag does not match `package.json`, the tag points at another commit than the one the run built, the version is already released, or it is not newer than the latest published release.

## Going public

While the repository is private, a stranger can neither download the release assets nor pull the image, and making the repository public does not change the image. GitHub's documentation says a new package's "default visibility is private", that a package linked to a repository "inherits the access permissions (but not the visibility) of the linked repository", and that "once you make a package public, you cannot make it private again" ([access control and visibility](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility)). So the owner switches these by hand, in this order:

1. The repository. In its Settings, under General, at the bottom under Danger Zone, choose Change repository visibility and make it public. The same from a shell:

   ```sh
   gh repo edit stavarengo/nook --visibility public --accept-visibility-change-consequences
   ```

2. The image package, which exists once the first release has run. Open the package from Packages on the repository's main page, then Package settings, and at the bottom under Danger Zone choose Change visibility, then Public, and type the package name to confirm. GitHub offers no command for this, and the change cannot be undone.

3. Who may create or move release tags. Anyone who can push a `v*` tag chooses the commit, and so the workflow, that a release runs. In the repository's Settings, open Rules, then Rulesets, choose New ruleset, then New tag ruleset. Name it, set Enforcement status to Active (the form starts at Disabled), target tags matching `v*`, turn on Restrict creations, Restrict updates and Restrict deletions, add Repository admin to the bypass list, and choose Create. Rulesets on a private repository need GitHub Pro or a higher plan; on GitHub Free, GitHub answers "Upgrade to GitHub Pro or make this repository public to enable this feature", so set this up right after the repository becomes public. Check that it is in force:

   ```sh
   gh api repos/stavarengo/nook/rulesets --jq '.[] | [.name, .target, .enforcement] | @tsv'
   ```

   The line for the new ruleset ends with `tag` and `active`.

Then check the way a stranger would, with nothing that can sign in:

```sh
docker run --rm quay.io/skopeo/stable:v1.13.3 copy --src-no-creds docker://ghcr.io/stavarengo/nook:0.1.0 dir:/tmp/image
docker run --rm node:22 sh -c 'npm install -g https://github.com/stavarengo/nook/releases/latest/download/nook.tgz && nook --version'
```

The first command ends with `Writing manifest to image destination` instead of a refusal such as `unauthorized`, and the second ends with the released version.
