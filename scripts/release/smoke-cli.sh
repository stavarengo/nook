#!/bin/sh
# Installs the CLI package into a clean Node.js 22 container, the way a user does, and builds a new app with it.
# Usage: smoke-cli.sh <package.tgz> <version>
set -eu

docker run --rm -i -e "VERSION=$2" node:22 sh -ec '
    cat > /tmp/nook.tgz
    npm install --global --no-audit --no-fund /tmp/nook.tgz
    installed=$(nook --version)
    echo "nook --version prints $installed"
    test "$installed" = "$VERSION"
    nook docs cli > /tmp/cli.md
    head -n 1 /tmp/cli.md | grep -qx "# CLI reference"
    cd /tmp
    nook new demo --no-git
    cd demo
    nook build
    node -e "
        const { artifact } = JSON.parse(require(\"node:fs\").readFileSync(\".nook/artifacts/demo.json\", \"utf8\"));
        if (artifact?.format !== \"nook.artifact.v2\" || artifact.createdWith?.nook !== process.env.VERSION) throw new Error(\"nook build wrote no artifact of this version.\");
        console.log(\"nook build wrote a \" + artifact.format + \" artifact with nook \" + artifact.createdWith.nook + \".\");
    "
' < "$1"
