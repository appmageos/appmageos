#!/usr/bin/env bash
# Runs inside mkosi while it makes the boot image (mkosi.initrd.conf): notes its packages next to the finished image, for
# scripts/check-image-packages.py. mkosi's own ManifestFormat= can't be used here: its built-in boot image resets it.
set -euo pipefail
cd "$BUILDROOT/var/lib/pacman/local"
printf '%s\n' */ >"$OUTPUTDIR/initrd.packages"
