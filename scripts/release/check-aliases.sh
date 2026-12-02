#!/bin/sh
# Fails if moving the image tags <major>.<minor> and latest to this version would move either of them to an older version, read from the version label of the image each tag points at now. A tag that does not exist yet, or already points at this version, may move. Run it under the publish lock, signed in to the registry, after the version tag was pushed.
# Usage: check-aliases.sh <image> <version>
set -eu

image=$1
version=$2

listing=$(skopeo list-tags "docker://$image")
tags=$(printf '%s' "$listing" | jq -r '.Tags[]')
for alias in "${version%.*}" latest; do
    if ! printf '%s\n' "$tags" | grep -qxF "$alias"; then
        echo "$image:$alias does not exist yet."
        continue
    fi
    current=$(skopeo inspect --format '{{index .Labels "org.opencontainers.image.version"}}' "docker://$image:$alias")
    if [ -z "$current" ]; then
        echo "::error::$image:$alias points at an image without a version label, so this run cannot tell whether $version is newer." >&2
        exit 1
    fi
    if [ "$(printf '%s\n%s\n' "$current" "$version" | sort -V | tail -n 1)" != "$version" ]; then
        echo "::error::$image:$alias points at $current, which is newer than $version, so this run does not move it. A newer version is partly published: finish it with a re-run." >&2
        exit 1
    fi
    echo "$image:$alias points at $current, so moving it to $version does not go backwards."
done
