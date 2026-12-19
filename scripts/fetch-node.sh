#!/usr/bin/env bash
# Install the pinned Node.js LTS release (official nodejs.org tarball, sha256-checked) for the current user.
# bootstrap.sh uses it when the system Node.js is missing or older than the build needs
# (Ubuntu 24.04 ships Node.js 18). Idempotent: does nothing when that version is already installed.
#
#   scripts/fetch-node.sh [<prefix>]     default prefix: $HOME/.local
#
# Installs to <prefix>/lib/node-v<version>-linux-x64 and links node, npm and npx into <prefix>/bin.
set -euo pipefail

readonly VERSION="24.24.0"
readonly SHA256="e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17"  # node-v$VERSION-linux-x64.tar.xz
readonly PREFIX="${1:-$HOME/.local}"
readonly NAME="node-v$VERSION-linux-x64"
readonly URL="https://nodejs.org/dist/v$VERSION/$NAME.tar.xz"
readonly DEST="$PREFIX/lib/$NAME"

[[ "$(uname -m)" == "x86_64" ]] || { echo "fetch-node: x86_64 only" >&2; exit 1; }
mkdir -p "$PREFIX/bin" "$PREFIX/lib"
if [[ ! -x "$DEST/bin/node" ]] || [[ "$("$DEST/bin/node" --version)" != "v$VERSION" ]]; then
    work="$(mktemp -d)"
    trap 'rm -rf "$work"' EXIT
    curl --fail --silent --show-error --location --retry 3 --output "$work/node.tar.xz" "$URL"
    echo "$SHA256  $work/node.tar.xz" | sha256sum --check --quiet - || { echo "fetch-node: digest mismatch for $URL" >&2; exit 1; }
    tar -xJf "$work/node.tar.xz" -C "$work"
    rm -rf "$DEST"
    mv "$work/$NAME" "$DEST"
fi
for tool in node npm npx; do ln -sfn "$DEST/bin/$tool" "$PREFIX/bin/$tool"; done
echo "Node.js $("$PREFIX/bin/node" --version) in $PREFIX/bin"
