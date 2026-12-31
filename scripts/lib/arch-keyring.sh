#!/usr/bin/env bash
# The Arch packager keys this build trusts. The package snapshots are pinned, but a packager's key has an end date, and
# Arch renews it in a newer archlinux-keyring. A snapshot whose own list has run out can't be installed any more, so the
# list is pinned here on its own. When packages are refused with "unknown trust": take version and SHA-256 of the newest
# archlinux-keyring from a newer snapshot's core.db, check the package's signature once, and change the same two values
# in the "# packager keys only" line of the container recipes (scripts/test/arch-keyring.test.mjs compares them).
readonly ARCH_KEYRING_VERSION="20261204-1"
readonly ARCH_KEYRING_SHA256="adddf1ca7b3f89731c9821b6dad9f69c438a407bc977ff43c16f7d0cfc1d3303"

# arch_keyring_files <folder>: puts archlinux.gpg, -trusted and -revoked of the pinned package into the folder.
arch_keyring_files() {
  local file="archlinux-keyring-$ARCH_KEYRING_VERSION-any.pkg.tar.zst" work
  work="$(mktemp -d)" || return 1
  if curl --fail --silent --show-error --location --retry 5 --retry-all-errors --retry-delay 10 \
      --output "$work/$file" "https://archive.archlinux.org/packages/a/archlinux-keyring/$file" \
    && { echo "$ARCH_KEYRING_SHA256  $work/$file" | sha256sum -c --status \
      || { echo "The Arch keyring package is not the pinned one; it is not used." >&2; false; }; } \
    && tar -I zstd -xf "$work/$file" -C "$work" usr/share/pacman/keyrings \
    && mkdir -p "$1" && install -m 0644 "$work"/usr/share/pacman/keyrings/archlinux* "$1/"; then
    rm -rf "$work"
  else
    rm -rf "$work"; return 1
  fi
}

# arch_keyring_tree <cache folder>: prints a folder to lay over mkosi's tools. The list has a name of its own there, so
# it is read beside the snapshot's list and neither replaces the other.
arch_keyring_tree() {
  local tree="$1/$ARCH_KEYRING_VERSION" part
  if [[ ! -f "$tree/complete" ]]; then
    rm -rf "$tree"
    arch_keyring_files "$tree/files" || return 1
    mkdir -p "$tree/root/usr/share/pacman/keyrings"
    for part in .gpg -trusted -revoked; do
      mv "$tree/files/archlinux$part" "$tree/root/usr/share/pacman/keyrings/archlinux-renewed$part" || return 1
    done
    touch "$tree/complete"
  fi
  printf '%s\n' "$tree/root"
}
