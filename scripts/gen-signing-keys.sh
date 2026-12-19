#!/usr/bin/env bash
set -euo pipefail
# Generate AppMage's release signing material, OUTSIDE the repo.
#
#   $APPMAGE_KEYS_DIR/               (default: ../keys, never committed)
#     appmage-secureboot.key/.crt    RSA-4096 self-signed X.509 -- signs
#                                    systemd-boot + the release UKIs
#     gnupg/                         dedicated GnuPG home for...
#     appmage-release.pub.asc        ...the ed25519 release signing key,
#                                    whose PRIVATE half stays in gnupg/
#
# The public halves are copied into the repo under signing/ so anyone can
# verify a downloaded image / an enrolled Secure Boot key.
#
# Idempotent: never overwrites an existing private key. Re-run safely to
# (re)export the public halves.
#
# Usage: scripts/gen-signing-keys.sh

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[[ -f "$ROOT_DIR/.secrets/build.env" ]] && { set -a; . "$ROOT_DIR/.secrets/build.env"; set +a; }
KEYS_DIR="${APPMAGE_KEYS_DIR:-$(cd "$ROOT_DIR/.." && pwd)/keys}"
SIGNING_DIR="$ROOT_DIR/signing"

mkdir -p "$KEYS_DIR"; chmod 700 "$KEYS_DIR"
mkdir -p "$SIGNING_DIR"

command -v openssl >/dev/null || { echo "openssl is required" >&2; exit 127; }
command -v gpg >/dev/null || { echo "gpg is required" >&2; exit 127; }

# --- Secure Boot key -------------------------------------------------------
SB_KEY="$KEYS_DIR/appmage-secureboot.key"
SB_CRT="$KEYS_DIR/appmage-secureboot.crt"
if [[ -f "$SB_KEY" ]]; then
  echo "==> Secure Boot key already exists: $SB_KEY (leaving it)"
else
  echo "==> Generating Secure Boot key -> $SB_KEY"
  openssl req -x509 -newkey rsa:4096 -nodes -sha256 -days 3650 \
    -keyout "$SB_KEY" -out "$SB_CRT" \
    -subj "/O=AppMage/CN=AppMage OS Secure Boot Key"
  chmod 600 "$SB_KEY"; chmod 644 "$SB_CRT"
fi
cp -f "$SB_CRT" "$SIGNING_DIR/appmage-secureboot.crt"

# --- Disk-unlock PCR key (TASK-910) -------------------------------------------
# Signs every UKI's PCR 11 policy for the enter-initrd phase only, separately
# from the Secure Boot key (disk-encryption-and-home-storage.md §5.3). RSA 2048:
# the size every TPM2 can verify. Losing it means re-sealing every protected
# install with its recovery key after the next update; keep it with the
# Secure Boot key.
PCR_KEY="$KEYS_DIR/appmage-pcr-unlock.key"
PCR_CRT="$KEYS_DIR/appmage-pcr-unlock.crt"
if [[ -f "$PCR_KEY" ]]; then
  echo "==> Disk-unlock PCR key already exists: $PCR_KEY (leaving it)"
else
  echo "==> Generating disk-unlock PCR key -> $PCR_KEY"
  openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 3650 \
    -keyout "$PCR_KEY" -out "$PCR_CRT" \
    -subj "/O=AppMage/CN=AppMage OS disk-unlock PCR key"
  chmod 600 "$PCR_KEY"; chmod 644 "$PCR_CRT"
fi

# --- Release artifact GPG key -------------------------------------------------
GNUPGHOME_DIR="$KEYS_DIR/gnupg"
RELEASE_UID="AppMage OS Release Signing <release@appmage.online>"
mkdir -p "$GNUPGHOME_DIR"; chmod 700 "$GNUPGHOME_DIR"
export GNUPGHOME="$GNUPGHOME_DIR"

if gpg --list-secret-keys "release@appmage.online" >/dev/null 2>&1; then
  echo "==> Release GPG key already exists in $GNUPGHOME_DIR (leaving it)"
else
  echo "==> Generating release GPG key ($RELEASE_UID)"
  gpg --batch --pinentry-mode loopback --passphrase '' \
    --quick-generate-key "$RELEASE_UID" ed25519 sign 3y
fi

gpg --armor --export "release@appmage.online" > "$KEYS_DIR/appmage-release.pub.asc"
cp -f "$KEYS_DIR/appmage-release.pub.asc" "$SIGNING_DIR/appmage-release.pub.asc"

echo
echo "==> Done. Public material committed under signing/ :"
echo "    - signing/appmage-secureboot.crt"
echo "    - signing/appmage-release.pub.asc"
echo
echo "Secure Boot cert fingerprint:"
openssl x509 -in "$SB_CRT" -noout -fingerprint -sha256
echo
echo "Release GPG key:"
gpg --list-keys --keyid-format long "release@appmage.online" | sed 's/^/    /'
echo
echo "Set APPMAGE_KEYS_DIR=$KEYS_DIR (or add it to .secrets/build.env) if it is not the default."
