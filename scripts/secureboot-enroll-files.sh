#!/usr/bin/env bash
# Put the Secure Boot enrollment files on the image's ESP (called by
# scripts/build-os.sh; TASK-219).
#
#   scripts/secureboot-enroll-files.sh <profile> <efi-dir> [<signing.key> <signing.crt>]
#
# Writes <efi-dir>/loader/keys/AppMageOS/{PK,KEK,db}.auth.
# systemd-boot shows that directory, only while the firmware is in Setup Mode,
# as the menu entry "Enroll Secure Boot keys: AppMageOS";
# loader.conf (mkosi.extra/efi/loader/loader.conf) says `secure-boot-enroll
# manual`, so nothing is ever enrolled without the person choosing it.
# The files enroll our certificate as PK and next to Microsoft's KEK and db
# certificates (scripts/release-keys/secureboot-enroll.sh).
#
# Where our certificate comes from:
#   release  signing/secureboot/enroll/{PK,KEK,db}.auth from the key ceremony
#            (made with the Secure Boot ROOT key, which a build never has),
#            after checking that the signing certificate chains to
#            signing/secureboot/enroll/root.crt and that db holds the root
#            and every Microsoft certificate. Without ceremony files (a test
#            release), they are made here from the signing key itself.
#   dev      made here from mkosi.key/mkosi.crt, the key the dev image is signed with.
# Making them runs in the pinned tools container (scripts/release-keys/Dockerfile).
# Never reads ~/Projects/keys except the signing key/certificate passed in.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# The key tooling (scripts/release-keys/) is not part of the public source. Without it a dev
# image carries no enrollment entry; a release build is refused earlier, in build-os.sh.
TOOLS="$ROOT/scripts/release-keys"
# shellcheck source=release-keys/lib.sh
[[ -f "$TOOLS/lib.sh" ]] && source "$TOOLS/lib.sh"
RK_SB_ENROLL_NAME="${RK_SB_ENROLL_NAME:-AppMageOS}"
PROFILE="${1:?usage: $0 <profile> <efi-dir> [<signing.key> <signing.crt>]}"
EFI="${2:?efi dir}"
KEY="${3:-}" CRT="${4:-}"
DEST="$EFI/loader/keys/$RK_SB_ENROLL_NAME"
CEREMONY="$ROOT/signing/secureboot/enroll"
SIGLIST="$TOOLS/secureboot-siglist.py"
MS="$ROOT/signing/secureboot/microsoft"

make_files() {  # make_files <key> <crt>
  local key crt out image
  key="$(readlink -f "$1")" crt="$(readlink -f "$2")"
  out="$(mktemp -d "${TMPDIR:-/tmp}/appmage-sb-enroll-out.XXXXXX")"
  image="$("$TOOLS/ensure-tools-image.sh")"
  docker run --rm --network none --user "$(id -u):$(id -g)" -e TMPDIR=/tmp \
    -v "$TOOLS:/release-keys:ro" -v "$MS:/microsoft:ro" \
    -v "$key:/in/sb.key:ro" -v "$crt:/in/sb.crt:ro" -v "$out:/out" \
    -e APPMAGE_SB_MICROSOFT_DIR=/microsoft "$image" \
    bash /release-keys/secureboot-enroll.sh --cert /in/sb.crt --key /in/sb.key --out /out/keys
  mkdir -p "$DEST"
  install -m 0644 "$out/keys/PK.auth" "$out/keys/KEK.auth" "$out/keys/db.auth" "$DEST/"
  rm -rf "$out"
}

case "$PROFILE" in
  release)
    if [[ -f "$CEREMONY/PK.auth" && -f "$CEREMONY/KEK.auth" && -f "$CEREMONY/db.auth" && -f "$CEREMONY/root.crt" ]]; then
      [[ -n "$CRT" && -f "$CRT" ]] || { echo "Ceremony enrollment files present but no signing certificate to check them against." >&2; exit 1; }
      # A machine that enrolls these files must accept what this build signs.
      openssl verify -CAfile "$CEREMONY/root.crt" "$CRT" >/dev/null \
        || { echo "The Secure Boot signing certificate does not chain to $CEREMONY/root.crt: enrolling would lock this image out." >&2; exit 1; }
      root_sha="$(openssl x509 -in "$CEREMONY/root.crt" -outform DER | sha256sum | cut -d' ' -f1)"
      db="$(python3 -I "$SIGLIST" --json "$CEREMONY/db.auth")"
      for want in "$root_sha" $(awk '$2 ~ /^db\// {print $1}' "$MS/SHA256SUMS"); do
        grep -q "\"sha256\": \"$want\"" <<<"$db" || { echo "$CEREMONY/db.auth lacks certificate $want" >&2; exit 1; }
      done
      kek="$(python3 -I "$SIGLIST" --json "$CEREMONY/KEK.auth")"
      for want in "$root_sha" $(awk '$2 ~ /^KEK\// {print $1}' "$MS/SHA256SUMS"); do
        grep -q "\"sha256\": \"$want\"" <<<"$kek" || { echo "$CEREMONY/KEK.auth lacks certificate $want" >&2; exit 1; }
      done
      mkdir -p "$DEST"
      install -m 0644 "$CEREMONY/PK.auth" "$CEREMONY/KEK.auth" "$CEREMONY/db.auth" "$DEST/"
      echo "==> Secure Boot enrollment: ceremony files (root CA + Microsoft) -> ESP loader/keys/$RK_SB_ENROLL_NAME"
    elif [[ -n "$KEY" && -f "$KEY" && -n "$CRT" && -f "$CRT" ]]; then
      echo "WARNING: no ceremony enrollment files in signing/secureboot/enroll/; enrolling the signing" >&2
      echo "         certificate itself (fine for a test release, NOT for a real one)." >&2
      make_files "$KEY" "$CRT"
    else
      echo "WARNING: no Secure Boot key: the image carries no enrollment entry (mkosi's ephemeral key)." >&2
    fi ;;
  dev)
    if [[ ! -x "$TOOLS/ensure-tools-image.sh" ]]; then
      echo "WARNING: no Secure Boot key tooling in this checkout: the dev image carries no enrollment entry." >&2
    elif [[ -f "$ROOT/mkosi.key" && -f "$ROOT/mkosi.crt" ]]; then
      make_files "$ROOT/mkosi.key" "$ROOT/mkosi.crt"
      echo "==> Secure Boot enrollment: dev key (mkosi.crt) + Microsoft -> ESP loader/keys/$RK_SB_ENROLL_NAME"
    else
      echo "WARNING: no mkosi.key/mkosi.crt: the dev image carries no enrollment entry." >&2
    fi ;;
  *) echo "No Secure Boot enrollment files for profile '$PROFILE'." >&2 ;;
esac
