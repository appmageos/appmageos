#!/usr/bin/env bash
set -euo pipefail

# Pins one package to an exact, unmodified version from a specific Arch
# Linux Archive snapshot date, independent of the main snapshot pin in
# mkosi.conf's Mirror= -- for "keep this one package back
# for now" without rebuilding it from source. See
# mkosi.custom-packages/README.md for the companion mechanism
# (scripts/build-custom-package.sh) when you need a *patched* build
# instead of just an older unmodified one, and for how both land in the
# same PackageDirectories= override.
#
# Downloads the real prebuilt .pkg.tar.zst directly -- no compile, so
# this is fast and has zero build-toolchain risk. The Arch packager's signature
# is checked before the file is kept.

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
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
# The snapshot's own package list names the file; the server's folder page doesn't show the packages.
# verified-by: the package's own signature below
curl -sf --retry 3 -o "$work/repo.db" "$index_url$ARCH_REPO.db" || { echo "No snapshot at $index_url -- check the date and repo." >&2; exit 1; }
package_file="$(python3 -I - "$work/repo.db" "$NAME" <<'PY'
import re, sys, tarfile
with tarfile.open(sys.argv[1]) as repo:
    for member in repo:
        if member.name.endswith("/desc"):
            fields = dict(re.findall(r"%([A-Z0-9]+)%\n(.*)", repo.extractfile(member).read().decode()))
            if fields["NAME"] == sys.argv[2]:
                print(fields["FILENAME"])
PY
)"
if [[ ! "$package_file" =~ ^[A-Za-z0-9@._+:-]+\.pkg\.tar\.zst$ ]]; then
  echo "No package '$NAME' in $index_url" >&2
  exit 1
fi

echo "==> Found: $package_file"
mkdir -p "$REPO_DIR"
curl -sf --retry 3 -o "$work/$package_file" "$index_url$package_file"
curl -sf --retry 3 -o "$work/$package_file.sig" "$index_url$package_file.sig"
keyring="$ROOT_DIR/mkosi.tools/usr/share/pacman/keyrings/archlinux.gpg"
[[ -f "$keyring" ]] || keyring=/usr/share/pacman/keyrings/archlinux.gpg
install -d -m 0700 "$work/gnupg"
export GNUPGHOME="$work/gnupg"
gpg --batch --quiet --import "$keyring" 2>/dev/null || true
# A signature by a revoked key counts as good for gpg's exit code. An expired key is normal in an old snapshot.
signed() {
  local status signer revoked="${keyring%.gpg}-revoked"
  [[ -f "$revoked" ]] || { echo "The list of revoked Arch keys is missing: $revoked" >&2; return 1; }
  status="$(gpg --batch --status-fd 1 --verify "$work/$package_file.sig" "$work/$package_file" 2>/dev/null)" || return 1
  ! grep -q '^\[GNUPG:\] REVKEYSIG ' <<<"$status" || return 1
  signer="$(awk '$2 == "VALIDSIG" { print $NF }' <<<"$status")"
  [[ "$signer" =~ ^[0-9A-F]{40}$ ]] && ! grep -qi "^$signer" "$revoked"
}
signed || { echo "$package_file has no valid signature of an Arch packager; nothing was kept." >&2; exit 1; }
# The signature says that Arch made the package, not that it is the one asked for.
info="$(tar --zstd -xOf "$work/$package_file" .PKGINFO)"
pkgver="$(sed -n 's/^pkgver = //p' <<<"$info")"
[[ "$(sed -n 's/^pkgname = //p' <<<"$info")" == "$NAME" && -n "$pkgver" && "$package_file" == "$NAME-$pkgver-"* ]] \
  || { echo "$package_file holds another package or version; nothing was kept." >&2; exit 1; }
mv "$work/$package_file" "$REPO_DIR/$package_file"
echo "==> Downloaded to $REPO_DIR/$package_file"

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
