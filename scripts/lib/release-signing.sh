# shellcheck shell=bash
# The one way AppMageOS release artifacts are signed. Sourced by
# sign-update-manifest.sh (role "update": OS-update channel pointers and
# manifests) and build-installer-media.sh (role "download": the image).
# Spec: project/docs/architecture/specs/release-engineering.md §7.
#
# Signature: ECDSA P-384 over SHA-384, DER, written to <file>.sig. Anyone
# checks it with
#   openssl dgst -sha384 -verify <public.pem> -signature <file>.sig <file>
# Installed machines do exactly that against every key in
# /usr/lib/appmage/update/trusted-keys/*.pem (role "update").
#
# Each role has its own key, named by an environment variable (or a line in
# .secrets/build.env):
#   update    APPMAGE_UPDATE_SIGNING_KEY
#   download  APPMAGE_DOWNLOAD_SIGNING_KEY
# The value is either
#   /path/to/key.pem                 a private key file (test releases only)
#   pkcs11:token=...;object=...;type=private   (or id=%NN instead of object)
#                                    a key in a PKCS#11 device (pico-hsm,
#                                    YubiKey PIV, softhsm2 in tests), with
#                                    APPMAGE_PKCS11_MODULE set to the device's
#                                    PKCS#11 module (opensc-pkcs11.so, ...).
#                                    The PIN is asked on the terminal by
#                                    pkcs11-tool, or read from the file named
#                                    by a pin-source=file:<path> attribute;
#                                    never from argv.
# One path for both: openssl hashes the file (SHA-384); the key file signs
# with openssl, the device key with OpenSC pkcs11-tool (raw ECDSA over the
# hash, DER output), the mechanism every target device has. The OpenSSL
# pkcs11 provider is NOT used: pkcs11-provider 1.3 with OpenSSL 4.1 (the
# pinned Arch snapshot) fails digest-sign and crashes on exit (tested
# 2026-12-17). Every signature is then verified with openssl before it is
# kept. Keys are made by scripts/release-keys/.
#
# A signature is kept only after it verifies with the key's own public half,
# and only if that public half is one of the role's trusted keys:
#   update    APPMAGE_TRUSTED_KEYS_DIR  (default: the image's trust directory,
#             mkosi.extra/usr/lib/appmage/update/trusted-keys)
#   download  APPMAGE_DOWNLOAD_KEYS_DIR (default: signing/download-keys, the
#             key published beside the image)
# A signature no image (or no published key) accepts is refused here rather
# than published.

release_signing_root() { cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd; }

# .secrets/build.env (or APPMAGE_BUILD_ENV) supplies the keys; a variable
# already set in the environment wins over the file.
_release_load_env() {
  local root env_file u d m
  root="$(release_signing_root)"
  env_file="${APPMAGE_BUILD_ENV:-$root/.secrets/build.env}"
  [[ -f "$env_file" ]] || return 0
  u="${APPMAGE_UPDATE_SIGNING_KEY-}" d="${APPMAGE_DOWNLOAD_SIGNING_KEY-}" m="${APPMAGE_PKCS11_MODULE-}"
  set -a; . "$env_file"; set +a
  [[ -n "$u" ]] && APPMAGE_UPDATE_SIGNING_KEY="$u"
  [[ -n "$d" ]] && APPMAGE_DOWNLOAD_SIGNING_KEY="$d"
  [[ -n "$m" ]] && APPMAGE_PKCS11_MODULE="$m"
  return 0
}

release_signing_key() {  # <role>
  case "$1" in
    update) printf '%s\n' "${APPMAGE_UPDATE_SIGNING_KEY:-}" ;;
    download) printf '%s\n' "${APPMAGE_DOWNLOAD_SIGNING_KEY:-}" ;;
    *) echo "unknown signing role: $1 (update|download)" >&2; return 2 ;;
  esac
}

release_trusted_keys_dir() {  # <role>
  local root; root="$(release_signing_root)"
  case "$1" in
    update) printf '%s\n' "${APPMAGE_TRUSTED_KEYS_DIR:-$root/mkosi.extra/usr/lib/appmage/update/trusted-keys}" ;;
    download) printf '%s\n' "${APPMAGE_DOWNLOAD_KEYS_DIR:-$root/signing/download-keys}" ;;
    *) echo "unknown signing role: $1 (update|download)" >&2; return 2 ;;
  esac
}

# Check <key> is usable for <role>: an existing key file, or a pkcs11: URI
# with a module to open it.
_release_key_check() {  # <role> <key>
  if [[ -z "$2" ]]; then
    local var=APPMAGE_UPDATE_SIGNING_KEY; [[ "$1" == download ]] && var=APPMAGE_DOWNLOAD_SIGNING_KEY
    echo "No $1 signing key: set $var to a key file or pkcs11: URI (release-engineering.md §7)." >&2
    return 1
  elif [[ "$2" == pkcs11:* ]]; then
    [[ -n "${APPMAGE_PKCS11_MODULE:-}" && -f "${APPMAGE_PKCS11_MODULE}" ]] || {
      echo "The $1 signing key is a pkcs11: URI but APPMAGE_PKCS11_MODULE does not name the device's PKCS#11 module (e.g. /usr/lib/opensc-pkcs11.so)." >&2
      return 1; }
    command -v pkcs11-tool >/dev/null || { echo "pkcs11-tool (OpenSC) is needed to sign with a device key." >&2; return 1; }
  elif [[ ! -f "$2" ]]; then
    echo "No $1 signing key at $2 (release-engineering.md §7)." >&2
    return 1
  fi
}

# Split a pkcs11: URI (RFC 7512) into RELEASE_P11 (pkcs11-tool selection
# arguments) and RELEASE_P11_PIN_FILE.
_release_p11_parse() {  # <uri>
  local parsed
  parsed="$(python3 - "$1" <<'PY'
import sys, urllib.parse
uri = sys.argv[1][len("pkcs11:"):]
path, _, query = uri.partition("?")
attrs = {}
for part in path.split(";") + (query.split("&") if query else []):
    if "=" in part:
        k, v = part.split("=", 1)
        attrs[k] = urllib.parse.unquote_to_bytes(v)
out = []
if "token" in attrs: out += ["--token-label", attrs["token"].decode()]
if "object" in attrs: out += ["--label", attrs["object"].decode()]
if "id" in attrs: out += ["--id", attrs["id"].hex()]
if "object" not in attrs and "id" not in attrs:
    sys.exit("pkcs11: URI names no object= or id=")
pin = attrs.get("pin-source", b"").decode()
print(pin[len("file:"):] if pin.startswith("file:") else "")
print("\n".join(out))
PY
)" || return 1
  RELEASE_P11_PIN_FILE="$(head -1 <<<"$parsed")"
  mapfile -t RELEASE_P11 < <(tail -n +2 <<<"$parsed")
}

# pkcs11-tool against the configured module, logging in with the PIN file
# (through one command's environment) or by asking on the terminal.
_release_p11() {  # <args...>
  if [[ -n "$RELEASE_P11_PIN_FILE" ]]; then
    RELEASE_P11_PIN="$(cat "$RELEASE_P11_PIN_FILE")" \
      pkcs11-tool --module "$APPMAGE_PKCS11_MODULE" "${RELEASE_P11[@]}" --pin env:RELEASE_P11_PIN "$@"
  else
    pkcs11-tool --module "$APPMAGE_PKCS11_MODULE" "${RELEASE_P11[@]}" "$@"
  fi
}

# Is a key configured for <role>? (A key file that exists, or a pkcs11: URI.)
release_signing_configured() {  # <role>
  local key; key="$(release_signing_key "$1")" || return 1
  [[ "$key" == pkcs11:* || ( -n "$key" && -f "$key" ) ]]
}

# Write the public half (PEM) of <role>'s key to <out>.
release_signing_public_key() {  # <role> <out.pem>
  local key der; key="$(release_signing_key "$1")" || return 1
  _release_key_check "$1" "$key" || return 1
  if [[ "$key" == pkcs11:* ]]; then
    _release_p11_parse "$key" || return 1
    der="$(mktemp)"
    if ! pkcs11-tool --module "$APPMAGE_PKCS11_MODULE" "${RELEASE_P11[@]}" --read-object --type pubkey -o "$der" >/dev/null 2>&1 \
       || ! openssl pkey -pubin -inform DER -in "$der" -out "$2" 2>/dev/null; then
      rm -f "$der"; echo "Could not read the public half of the $1 signing key from the device." >&2; return 1
    fi
    rm -f "$der"
  else
    openssl pkey -in "$key" -pubout -out "$2" 2>/dev/null || {
      echo "Could not read the public half of the $1 signing key." >&2; return 1; }
  fi
}

# Is <pub.pem> one of <role>'s trusted keys? Compares the DER public keys.
_release_key_is_trusted() {  # <role> <pub.pem>
  local dir want k; dir="$(release_trusted_keys_dir "$1")"
  want="$(openssl pkey -pubin -in "$2" -outform DER 2>/dev/null | sha256sum | cut -d' ' -f1)"
  for k in "$dir"/*.pem; do
    [[ -f "$k" ]] || continue
    [[ "$(openssl pkey -pubin -in "$k" -outform DER 2>/dev/null | sha256sum | cut -d' ' -f1)" == "$want" ]] && return 0
  done
  return 1
}

# Is <file>.sig a signature of <file> by one of <role>'s trusted keys?
release_signature_trusted() {  # <role> <file>
  local k; [[ -s "$2.sig" ]] || return 1
  for k in "$(release_trusted_keys_dir "$1")"/*.pem; do
    [[ -f "$k" ]] && openssl dgst -sha384 -verify "$k" -signature "$2.sig" "$2" >/dev/null 2>&1 && return 0
  done
  return 1
}

# Sign <file> -> <file>.sig with <role>'s key. Fails, leaving no .sig,
# unless the signature verifies with a trusted key of that role.
release_sign() (  # <role> <file>   (subshell: its temp dir always goes)
  role="$1"; file="$2"
  [[ -f "$file" ]] || { echo "No such file: $file" >&2; exit 1; }
  key="$(release_signing_key "$role")" || exit 1
  _release_key_check "$role" "$key" || exit 1
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  release_signing_public_key "$role" "$tmp/pub.pem" || exit 1
  if ! _release_key_is_trusted "$role" "$tmp/pub.pem"; then
    echo "REFUSING: the $role signing key is not in $(release_trusted_keys_dir "$role"); nothing would accept this signature." >&2
    exit 1
  fi
  rm -f "$file.sig"
  if [[ "$key" == pkcs11:* ]]; then
    _release_p11_parse "$key" || exit 1
    openssl dgst -sha384 -binary -out "$tmp/hash" "$file"
    _release_p11 --login --sign --mechanism ECDSA --signature-format openssl \
      -i "$tmp/hash" -o "$tmp/sig" >/dev/null 2>"$tmp/err" || {
      echo "Signing $file with the device key failed: $(head -c 400 "$tmp/err")" >&2; exit 1; }
  else
    openssl dgst -sha384 -sign "$key" -out "$tmp/sig" "$file" || {
      echo "Signing $file failed." >&2; exit 1; }
  fi
  openssl dgst -sha384 -verify "$tmp/pub.pem" -signature "$tmp/sig" "$file" >/dev/null || {
    echo "REFUSING: the signature made for $file does not verify." >&2; exit 1; }
  mv "$tmp/sig" "$file.sig"
)

# Read .secrets/build.env once, when this library is sourced, so every
# function (and command substitution) sees the same keys and module.
_release_load_env
