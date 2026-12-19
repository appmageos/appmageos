#!/usr/bin/env bash
set -euo pipefail
# Files mkosi writes itself (extension-release) take this umask.
umask 022

readonly ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly NAME="${1:-}"
readonly SUBSYSTEM_DIR="$ROOT_DIR/subsystems/$NAME"
readonly KEY_DIR="$ROOT_DIR/.runtime/subsystem-keys"
readonly VERITY_KEY="$KEY_DIR/dev-verity.key"
readonly VERITY_CERT="$KEY_DIR/dev-verity.crt"

if [[ ! "$NAME" =~ ^[a-z][a-z0-9-]{0,63}$ || ! -f "$SUBSYSTEM_DIR/payload.json" || ! -f "$SUBSYSTEM_DIR/mkosi.conf" ]]; then
  echo "Usage: $0 <declared subsystem name>" >&2
  exit 2
fi

manifest="$SUBSYSTEM_DIR/sysext.extra/usr/share/appmage/extensions/$NAME/manifest.json"
release="$SUBSYSTEM_DIR/sysext.extra/usr/lib/extension-release.d/extension-release.appmage-$NAME"
payload="$SUBSYSTEM_DIR/payload.json"

source_fingerprint() {
  (cd "$SUBSYSTEM_DIR" && find . -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1)
}

jq -e '.apiVersion == 1 and .kind == "subsystem"' "$manifest" >/dev/null
jq -e '.schemaVersion == 1 and .subsystem == $name' --arg name "$NAME" "$payload" >/dev/null
grep -qx 'ID=appmageos' "$release"
grep -qx 'SYSEXT_LEVEL=2026.06' "$release"

if [[ ! -s "$VERITY_KEY" || ! -s "$VERITY_CERT" ]]; then
  install -d -m0700 "$KEY_DIR"
  openssl req -x509 -newkey rsa:2048 -nodes -days 30 \
    -subj '/CN=AppMageOS development extension signing/' \
    -keyout "$VERITY_KEY" -out "$VERITY_CERT" >/dev/null 2>&1
  chmod 0600 "$VERITY_KEY"
fi

# Git keeps no directory modes, so a checkout made with umask 002 gives
# group-writable trees, and the extension's /usr (merged over the host's)
# came out 0775. Strip group/other write from everything the image copies.
chmod -R go-w "$SUBSYSTEM_DIR/sysext.extra" "$ROOT_DIR/subsystems/base-tree"

mkosi -C "$SUBSYSTEM_DIR" -f build
test -s "$ROOT_DIR/dist/subsystems/appmage-$NAME.raw"
echo "Compressing appmage-$NAME.raw using zstd..."
zstd -3 -f --rm "$ROOT_DIR/dist/subsystems/appmage-$NAME.raw"

raw_artifact="$ROOT_DIR/dist/subsystems/appmage-$NAME.raw.zst"
jq \
  --arg source_sha256 "$(source_fingerprint)" \
  --arg built_at "$(date --utc +%Y-%m-%dT%H:%M:%SZ)" \
  --arg raw_sha256 "$(sha256sum "$raw_artifact" | cut -d' ' -f1)" \
  --argjson raw_size "$(stat -c %s "$raw_artifact")" \
  '.sourceSha256 = $source_sha256 |
  .builtAt = $built_at |
  .artifacts = {
    "raw": {"file": ("appmage-" + .subsystem + ".raw.zst"), "sha256": $raw_sha256, "size": $raw_size}
  }' "$payload" > "$ROOT_DIR/dist/subsystems/appmage-$NAME.payload.json"

echo "Built and compressed appmage-$NAME sysext in dist/subsystems"
