#!/usr/bin/env bash
# Gives this host's pacman the Arch packager keys that mkosi needs to check the pinned snapshot of its tools tree
# (ToolsTreeMirror= in mkosi.conf). A distribution's own archlinux-keyring is often too old for it.
# Version and checksum of the list: scripts/lib/arch-keyring.sh.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib/arch-keyring.sh"

work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
echo "==> Fetching the Arch packager keys $ARCH_KEYRING_VERSION"
arch_keyring_files "$work/keys" || { echo "Nothing was installed." >&2; exit 1; }
sudo install -d -m 0755 /usr/share/pacman/keyrings
sudo install -m 0644 "$work"/keys/* /usr/share/pacman/keyrings/
sudo pacman-key --init
sudo pacman-key --populate archlinux
echo "==> The Arch packager keys are up to date."
