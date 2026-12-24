#!/usr/bin/env bash
set -euo pipefail

# Packages the release image as the public distributable artifact:
# dist/public/AppMageOS-<version>-x86_64.img.xz (+ .sha256).
#
# The release image is the distributable medium itself — it boots straight
# into the installer/live environment until a user installs, enables USB
# persistence, or (once enabled) erases a target disk. There is no separate
# "live" image to build and no installed payload to embed into it.
#
# By default this reuses the newest existing dist/release/appmageos-release_*.raw
# instead of rebuilding — mkosi builds are slow, and re-running this after an
# unrelated change (e.g. touching docs) shouldn't force a fresh OS build.
# Pass --rebuild to force a fresh `just build-os release` regardless.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

REBUILD=false
for arg in "$@"; do
  case "$arg" in
    --rebuild|--force)
      REBUILD=true
      ;;
    *)
      echo "Usage: $0 [--rebuild]" >&2
      exit 2
      ;;
  esac
done

find_release_image() {
  find -L dist/release -maxdepth 1 -type f -name 'appmageos-release_*.raw' -printf '%T@ %p\n' 2>/dev/null \
    | sort -n | tail -n 1 | cut -d' ' -f2-
}

release_image="$(find_release_image)"

if [[ "$REBUILD" == true ]]; then
  echo "==> --rebuild requested, building release image..."
  ./scripts/build-os.sh release
  release_image="$(find_release_image)"
elif [[ -z "$release_image" ]]; then
  echo "==> No existing release image found, building one..."
  ./scripts/build-os.sh release
  release_image="$(find_release_image)"
else
  echo "==> Reusing existing release image: $release_image (pass --rebuild to force a fresh build)"
fi

[[ -n "$release_image" && -f "$release_image" ]] || { echo "Release image was not produced." >&2; exit 1; }
release_image="$(readlink -f "$release_image")"
scripts/check-image-packages.py releasable "$release_image"

version="$(basename "$release_image" .raw)"
version="${version#appmageos-release_}"

mkdir -p dist/public
public_image="dist/public/AppMageOS-${version}-x86_64.img"
# dist/release and dist/public can be on different filesystems/mounts
# (seen: dist/release under a separate /opt-data mount), so a hard link
# isn't always possible — fall back to a copy rather than failing outright.
rm -f "$public_image"
ln "$release_image" "$public_image" 2>/dev/null || cp "$release_image" "$public_image"

echo "==> Compressing..."
xz -T0 -6 -f -k "$public_image"
(cd dist/public && sha256sum "$(basename "$public_image").xz" > "$(basename "$public_image").xz.sha256")

# Detached signature over the compressed image, so a downloader can verify
# authenticity, not just integrity: <image>.xz.sig (ECDSA P-384 / SHA-384,
# DER) made with the download signing key, plus that key's public half as
# AppMageOS-download-signing-key.pem. One code path for every signature,
# scripts/lib/release-signing.sh (APPMAGE_DOWNLOAD_SIGNING_KEY = key file or
# pkcs11: URI; release-engineering.md §7). A configured key that fails to
# sign stops the build; no key at all leaves the image unsigned with a
# warning, and publish-release.sh says so again.
source "$ROOT_DIR/scripts/lib/release-signing.sh"
rm -f "$public_image.xz.asc" "$public_image.xz.sig" dist/public/AppMageOS-download-signing-key.pem
if release_signing_configured download; then
  echo "==> Signing $(basename "$public_image").xz"
  release_sign download "$public_image.xz"
  release_signing_public_key download dist/public/AppMageOS-download-signing-key.pem
else
  echo "WARNING: no download signing key -- set APPMAGE_DOWNLOAD_SIGNING_KEY (release-engineering.md §7); artifact will be unsigned." >&2
fi

# version.json is the website's single source of truth for "latest version"
# (see project/docs/architecture/specs/release-engineering.md §4) — it is
# only ever written here, at packaging time, never hand-edited.
# The ID build-os.sh stamped into the image's os-release. Re-deriving it from
# HEAD here published the wrong build when a commit landed mid-build
# (2026-12-01: version.json said 879e5c59, the image said b2be178d).
build_id="$(cat .runtime/build-id-release 2>/dev/null || true)"
if [[ -z "$build_id" ]]; then
  echo "ERROR: .runtime/build-id-release missing -- cannot tell which build $release_image is; rebuild with --rebuild." >&2
  exit 1
fi
published_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
cat > dist/public/version.json <<EOF
{
  "version": "${version}",
  "buildId": "${build_id}",
  "releaseNotesUrl": "/docs/user/release-notes#v${version//./-}",
  "publishedAt": "${published_at}"
}
EOF

echo "==> Packaging Incus release VM image bundle (qcow2 + metadata)..."
./scripts/package-incus-image.sh release

echo "Installer media: $public_image.xz"
echo "Version manifest: dist/public/version.json"
echo "Incus VM bundle: dist/release/appmageos.qcow2"
