#!/bin/sh
# Fails unless /app in the server image holds the same entries as the CLI package, apart from node_modules: the same files with the same bytes and permission bits, and the same symbolic links with the same targets.
# Usage: check-image-files.sh <image> <platform> <package.tgz>
set -eu

image=$1
platform=$2
package=$3
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# One line per entry below the current directory, sorted. Fails when an entry cannot be listed or read.
# shellcheck disable=SC2016 # expanded by the shell that runs it, on the host and inside the image
list='set -eu
entries=$(find . -path ./node_modules -prune -o ! -type d -print)
printf "%s\n" "$entries" | LC_ALL=C sort | while IFS= read -r path; do
    if [ -L "$path" ]; then
        target=$(readlink "$path")
        printf "link %s -> %s\n" "$path" "$target"
    elif [ -f "$path" ]; then
        sum=$(sha256sum < "$path")
        mode=$(stat -c %a "$path")
        printf "file %s %s %s\n" "$mode" "${sum%% *}" "$path"
    else
        printf "other %s\n" "$path"
    fi
done'

mkdir "$work/package"
tar -xpzf "$package" -C "$work/package" --strip-components=1
(cd "$work/package" && sh -c "$list") > "$work/expected"
docker run --rm --platform "$platform" --entrypoint sh -w /app "$image" -c "$list" > "$work/actual"

if ! diff "$work/expected" "$work/actual" > "$work/diff"; then
    echo "/app in $image on $platform differs from $package. Lines with < are the package, lines with > the image:" >&2
    cat "$work/diff" >&2
    exit 1
fi
echo "/app in $image on $platform holds the $(wc -l < "$work/expected") entries of $package."
