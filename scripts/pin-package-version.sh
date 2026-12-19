#!/usr/bin/env bash
set -euo pipefail

# Pins one package to an exact, unmodified version from a specific Arch
# Linux Archive snapshot date, independent of the main snapshot pin in
# mkosi.pacman/etc/pacman.d/mirrorlist -- for "keep this one package back
# for now" without rebuilding it from source. See
# mkosi.custom-packages/README.md for the companion mechanism
# (scripts/build-custom-package.sh) when you need a *patched* build
# instead of just an older unmodified one, and for how both land in the
# same PackageDirectories= override.
#
# Downloads the real prebuilt .pkg.tar.zst directly -- no compile, so
# this is fast and has zero build-toolchain risk. Not signature-verified
# beyond archive.archlinux.org's own TLS (pacman's own SigLevel=Never in
# this repo's pacman.conf already trusts local/PackageDirectories=
# content unconditionally -- same trust boundary as
# build-custom-package.sh's own output).

readonly ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly REPO_DIR="$ROOT_DIR/.runtime/custom-packages"
readonly NAME="${1:-}"
readonly DATE="${2:-}"
readonly ARCH_REPO="${3:-core}"

if [[ -z "$NAME" || ! "$DATE" =~ ^[0-9]{4}/[0-9]{2}/[0-9]{2}$ ]]; then
  echo "Usage: $0 <package-name> <YYYY/MM/DD> [arch-repo=core]" >&2
  echo "  Example: $0 wayfire 2026/08/15 extra" >&2
  echo "  arch-repo is core, extra, or multilib -- check https://archive.archlinux.org/repos/<date>/ if unsure." >&2
  exit 2
fi

index_url="https://archive.archlinux.org/repos/$DATE/$ARCH_REPO/os/x86_64/"
echo "==> Looking up $NAME in $index_url"
listing="$(curl -sf "$index_url")" || { echo "No snapshot at $index_url -- check the date and repo." >&2; exit 1; }

# Match the exact package filename: <name>-<version>-<arch>.pkg.tar.zst,
# not a substring hit on some other package that happens to contain this
# name (e.g. "wayfire" must not match "wayfire-plugins-extra").
package_file="$(grep -oE "href=\"${NAME}-[^\"]+\.pkg\.tar\.zst\"" <<<"$listing" \
  | sed -E 's/^href="//; s/"$//' \
  | grep -E "^${NAME}-[0-9]" \
  | sort -V | tail -1)"

if [[ -z "$package_file" ]]; then
  echo "No package matching '$NAME-<version>-<arch>.pkg.tar.zst' found at $index_url" >&2
  exit 1
fi

echo "==> Found: $package_file"
mkdir -p "$REPO_DIR"
curl -sf -o "$REPO_DIR/$package_file" "$index_url$package_file"
echo "==> Downloaded to $REPO_DIR/$package_file"

# Extract name-version-release from the filename (strip -<arch>.pkg.tar.zst).
pkgver="$(sed -E "s/^${NAME}-//; s/-x86_64\.pkg\.tar\.zst$//; s/-any\.pkg\.tar\.zst$//" <<<"$package_file")"

cat <<EOF

==> REQUIRED next step, not optional: pacman resolves the SAME package
    name across multiple repos by picking the HIGHEST version, not by
    repo listing order -- dropping this file into PackageDirectories=
    alone will NOT make pacman prefer it over a newer version already in
    the main pinned snapshot. You must reference the exact version in
    mkosi.conf's (or the relevant subsystem's) packages= list using
    pacman's own native exact-version syntax:

        packages=
            ...
            ${NAME}=${pkgver}
            ...

    (This only reliably matters when the pinned-back version is OLDER
    than the main snapshot's. If it happens to be the same version --
    e.g. mirroring build-custom-package.sh's own kernel-config-fragment
    pattern -- plain "${NAME}" without the version works fine, since a
    tie between equal versions across repos DOES fall back to repo
    listing order.)

==> Then rebuild the image (just build-os) and document WHY this
    package is pinned back -- in mkosi.custom-packages/README.md or a
    tracked task, same as any override. An unexplained pinned-back
    package is exactly as confusing as an unpinned one.
EOF
