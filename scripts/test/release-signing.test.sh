#!/usr/bin/env bash
# release-signing.test.sh -- scripts/lib/release-signing.sh and
# scripts/sign-update-manifest.sh with throwaway P-384 keys in a temp dir
# (release-engineering.md §7). Checks the produced <file>.sig with openssl
# AND with the installed machine's own verifier (signed_artifacts.py).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok - $*"; }

mkkey() { openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-384 -pkeyopt ec_param_enc:named_curve -out "$1" 2>/dev/null; }
mkdir -p "$T/trust" "$T/dl" "$T/keys"
mkkey "$T/keys/update.key"; openssl pkey -in "$T/keys/update.key" -pubout -out "$T/trust/update.pem"
mkkey "$T/keys/other.key"
mkkey "$T/keys/dl.key"; openssl pkey -in "$T/keys/dl.key" -pubout -out "$T/dl/dl.pem"
echo '{"version":"0.3.0"}' > "$T/manifest.json"

# Isolate from the developer's real configuration.
export APPMAGE_TRUSTED_KEYS_DIR="$T/trust" APPMAGE_DOWNLOAD_KEYS_DIR="$T/dl" APPMAGE_BUILD_ENV=/dev/null
unset APPMAGE_UPDATE_SIGNING_KEY APPMAGE_DOWNLOAD_SIGNING_KEY APPMAGE_PKCS11_MODULE
sign() { "$ROOT/scripts/sign-update-manifest.sh" "$@"; }

# 1. Trusted key file: .sig verifies with openssl and with signed_artifacts.py.
APPMAGE_UPDATE_SIGNING_KEY="$T/keys/update.key" sign "$T/manifest.json" >/dev/null
[[ -s "$T/manifest.json.sig" ]] || fail "no signature written"
openssl dgst -sha384 -verify "$T/trust/update.pem" -signature "$T/manifest.json.sig" "$T/manifest.json" | grep -qx "Verified OK" \
  || fail "openssl does not verify the signature"
python3 - "$ROOT" "$T" <<'PY' || fail "signed_artifacts.check_signature rejected a good signature"
import pathlib, sys, types
root, t = map(pathlib.Path, sys.argv[1:3])
sys.path.insert(0, str(root / "mkosi.extra/usr/lib/appmage"))
class E(Exception): pass
sys.modules.setdefault("dbus", types.SimpleNamespace(DBusException=E, exceptions=types.SimpleNamespace(DBusException=E)))
from appmage_dbus_server import signed_artifacts as sa
sa.TRUSTED_KEYS_DIR = t / "trust"
assert sa.check_signature(t / "manifest.json", t / "manifest.json.sig") == "update.pem"
PY
pass "trusted key file signs; openssl and the device verifier accept it"

# 2. Tampering after signing is caught by the verifier.
cp "$T/manifest.json" "$T/m2.json"; cp "$T/manifest.json.sig" "$T/m2.json.sig"
echo '{"version":"9.9.9"}' > "$T/m2.json"
! openssl dgst -sha384 -verify "$T/trust/update.pem" -signature "$T/m2.json.sig" "$T/m2.json" >/dev/null 2>&1 \
  || fail "tampered file verified"
pass "tampered file does not verify"

# 3. A key no image trusts is refused, and no .sig is left behind.
rm -f "$T/manifest.json.sig"
if APPMAGE_UPDATE_SIGNING_KEY="$T/keys/other.key" sign "$T/manifest.json" 2>"$T/err"; then fail "untrusted key accepted"; fi
grep -q "REFUSING" "$T/err" || fail "untrusted key: wrong error: $(cat "$T/err")"
[[ ! -e "$T/manifest.json.sig" ]] || fail "untrusted key left a .sig"
pass "untrusted key refused, nothing written"

# 4. No key configured / missing key file / pkcs11 URI without a module.
if sign "$T/manifest.json" 2>"$T/err"; then fail "signed with no key"; fi
grep -q "APPMAGE_UPDATE_SIGNING_KEY" "$T/err" || fail "no-key error does not name the variable"
if APPMAGE_UPDATE_SIGNING_KEY="$T/keys/missing.key" sign "$T/manifest.json" 2>/dev/null; then fail "missing key file accepted"; fi
if APPMAGE_UPDATE_SIGNING_KEY="pkcs11:token=x;object=y" sign "$T/manifest.json" 2>"$T/err"; then fail "pkcs11 URI without module accepted"; fi
grep -q "APPMAGE_PKCS11_MODULE" "$T/err" || fail "pkcs11 error does not name APPMAGE_PKCS11_MODULE"
pass "missing key, missing file and missing PKCS#11 module all fail clearly"

# 5. A second trusted key (rotation) signs too.
openssl pkey -in "$T/keys/other.key" -pubout -out "$T/trust/other.pem"
APPMAGE_UPDATE_SIGNING_KEY="$T/keys/other.key" sign "$T/manifest.json" >/dev/null
openssl dgst -sha384 -verify "$T/trust/other.pem" -signature "$T/manifest.json.sig" "$T/manifest.json" >/dev/null \
  || fail "rotated key signature does not verify"
pass "second trusted key signs (rotation)"

# 6. Download role: its own key and trusted set; the update key is not accepted for it.
source "$ROOT/scripts/lib/release-signing.sh"
echo image > "$T/img.xz"
if APPMAGE_DOWNLOAD_SIGNING_KEY="$T/keys/update.key" release_sign download "$T/img.xz" 2>/dev/null; then
  fail "update key accepted for the download role"; fi
APPMAGE_DOWNLOAD_SIGNING_KEY="$T/keys/dl.key" release_sign download "$T/img.xz"
openssl dgst -sha384 -verify "$T/dl/dl.pem" -signature "$T/img.xz.sig" "$T/img.xz" >/dev/null || fail "download signature does not verify"
APPMAGE_DOWNLOAD_SIGNING_KEY="$T/keys/dl.key" release_signing_public_key download "$T/pub.pem"
grep -q "PRIVATE" "$T/pub.pem" && fail "public key export contains private material"
cmp -s <(openssl pkey -pubin -in "$T/pub.pem" -outform DER) <(openssl pkey -pubin -in "$T/dl/dl.pem" -outform DER) \
  || fail "exported public key differs"
pass "download role signs with its own key only and exports the public half"

# 7. Keys come from the build env file; a variable already set wins over it.
printf "APPMAGE_UPDATE_SIGNING_KEY='%s'\n" "$T/keys/update.key" > "$T/build.env"
rm -f "$T/manifest.json.sig"
APPMAGE_BUILD_ENV="$T/build.env" sign "$T/manifest.json" >/dev/null || fail "key from the build env file not used"
openssl dgst -sha384 -verify "$T/trust/update.pem" -signature "$T/manifest.json.sig" "$T/manifest.json" >/dev/null || fail "env-file signature"
if APPMAGE_BUILD_ENV="$T/build.env" APPMAGE_UPDATE_SIGNING_KEY="$T/keys/missing.key" sign "$T/manifest.json" 2>/dev/null; then
  fail "build env file overrode the environment"; fi
pass "build env file supplies the key; the environment wins over it"

echo "release-signing: all passed"
