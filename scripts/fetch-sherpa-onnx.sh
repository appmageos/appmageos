#!/usr/bin/env bash
# The ready-built sherpa-onnx libraries that the speech programs contain, checked before they are used.
#
# The crate's own build script would download the same package from GitHub and use it unchecked. Instead, this script
# downloads it, compares it with the SHA-256 in provenance.json and unpacks it to .runtime/sherpa-onnx/<version>. The
# .cargo/config.toml of both programs names that folder, so cargo never downloads the package itself: without this
# step, or with another package, the build stops.
#
#   scripts/fetch-sherpa-onnx.sh      before cargo builds wakeword-server or local-speech-server
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
record="$root/mkosi.extra/usr/share/licenses/appmage-speech/provenance.json"
version="$(sed -n 's/^  "version": "\([^"]*\)",$/\1/p' "$record")"
url="$(sed -n '/^  "prebuilt": {/,/^  }/s/^    "url": "\([^"]*\)",$/\1/p' "$record")"
sha256="$(sed -n '/^  "prebuilt": {/,/^  }/s/^    "sha256": "\([0-9a-f]\{64\}\)"$/\1/p' "$record")"
[[ -n "$version" && -n "$url" && -n "$sha256" ]] || { echo "fetch-sherpa-onnx: provenance.json names no checked package" >&2; exit 1; }

folder="$root/.runtime/sherpa-onnx/$version"
[[ "$(cat "$folder/package.sha256" 2>/dev/null)" == "$sha256" && -d "$folder/lib" ]] && exit 0

archive="$root/.runtime/cache/sherpa-onnx/$(basename "$url")"
mkdir -p "$(dirname "$archive")" "$(dirname "$folder")"
if [[ ! -f "$archive" ]]; then
  # A worktree takes the package the main checkout already has; it is checked below like any other.
  main="$(dirname "$(git -C "$root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || echo /none/x)")"
  kept="$main/.runtime/cache/sherpa-onnx/$(basename "$url")"
  [[ "$main" == "$root" || ! -f "$kept" ]] || cp "$kept" "$archive"
fi
work="$(mktemp -d "$folder.XXXXXX")"
trap 'rm -rf "$work"' EXIT
if ! sha256sum --check --quiet - <<<"$sha256  $archive" >/dev/null 2>&1; then
  curl --fail --silent --show-error --location --retry 3 --output "$work/package" "$url"
  sha256sum --check --quiet - <<<"$sha256  $work/package" >&2 || { echo "fetch-sherpa-onnx: $url is not the package we checked. Nothing was used." >&2; exit 1; }
  mv -f "$work/package" "$archive"
fi
mkdir "$work/new"
tar -xjf "$archive" -C "$work/new" --strip-components=1
echo "$sha256" > "$work/new/package.sha256"
rm -rf "$folder"
mv "$work/new" "$folder"
echo "fetch-sherpa-onnx: sherpa-onnx $version is checked and in $folder" >&2
