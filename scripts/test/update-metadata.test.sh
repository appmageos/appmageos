#!/usr/bin/env bash
# update-metadata.test.sh -- what scripts/update-metadata.py writes is exactly what an installed
# computer requires (signed_artifacts.FIELDS): a field added on one side only fails here.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
meta() { python3 "$ROOT/scripts/update-metadata.py" "$@"; }
mkdir "$T/trust"
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-384 -pkeyopt ec_param_enc:named_curve -out "$T/key" 2>/dev/null
openssl pkey -in "$T/key" -pubout -out "$T/trust/test.pem"
sign() { APPMAGE_BUILD_ENV=/dev/null APPMAGE_UPDATE_SIGNING_KEY="$T/key" APPMAGE_TRUSTED_KEYS_DIR="$T/trust" \
  "$ROOT/scripts/sign-update-manifest.sh" "$1" >/dev/null; }

seq="$(meta sequence)"
cat > "$T/facts" <<JSON
{"channel":"stable","version":"9.9.9","releaseSequence":$seq,"roothash":"ab","root":{"payloadSize":1},"verity":{"size":1},"uki":{"artifact":"x"}}
JSON
echo '{"schemaVersion":1,"subsystem":"demo","artifacts":{"raw":{"file":"x"}}}' > "$T/extension"
meta manifest "$T/manifest" "$T/facts"
meta channel "$T/channel" "$T/manifest"
meta extension "$T/extension"
meta image "$T/image" release
cp "$T/channel" "$T/refreshed"; meta refresh "$T/refreshed"
for f in manifest channel extension refreshed; do sign "$T/$f"; done
python3 - "$ROOT" "$T" <<'PY'
import json, os, pathlib, sys, types
root, t = map(pathlib.Path, sys.argv[1:3])
sys.path.insert(0, str(root / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import signed_artifacts as sa
sa.TRUSTED_KEYS_DIR, sa.IMAGE_RELEASE_FILE, sa.DEV_MODE_MARKER = t / "trust", t / "image", t / "none"
sa.os = types.SimpleNamespace(uname=lambda: types.SimpleNamespace(machine="x86_64"))
assert sa.image_sequence() > 0 and sa._now() > 0
binding = {"product", "kind", "channel", "profile", "architecture", "releaseSequence", "issuedAt", "expiresAt"}
for name, kind in (("manifest", "os-manifest"), ("channel", "os-channel"), ("refreshed", "os-channel"), ("extension", "extension")):
    document = sa.verify(t / name, t / f"{name}.sig", kind)
    written, required = binding & set(document), binding & set(sa.FIELDS[kind])
    assert written == required, f"{name}: written {written ^ required} on one side only"
    assert set(sa.FIELDS[kind]) <= set(document)
PY

# The warning comes while there is still time to sign the pointer again.
left() { python3 - "$T/channel" "$T/left" "$1" <<'PY'
import datetime, json, sys
end = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(days=float(sys.argv[3]))
json.dump({**json.load(open(sys.argv[1])), "expiresAt": end.strftime("%Y-%m-%dT%H:%M:%SZ")}, open(sys.argv[2], "w"))
PY
"$ROOT/scripts/check-update-channel.sh" stable "$T/left" 2>&1; }
left 89 >/dev/null || { echo "FAIL: a fresh pointer was reported" >&2; exit 1; }
for d in 29 -1; do
  if out="$(left "$d")"; then echo "FAIL: a pointer with $d days left was not reported" >&2; exit 1; fi
  [[ "$out" == *refresh-update-channel.sh* ]] || { echo "FAIL: the warning does not say what to do" >&2; exit 1; }
done
echo '<html>' > "$T/page"; code=0; "$ROOT/scripts/check-update-channel.sh" stable "$T/page" >/dev/null 2>&1 || code=$?
[[ "$code" == 2 ]] || { echo "FAIL: a page that is no pointer gave $code" >&2; exit 1; }

# The sequence belongs to one version: a version bump without a new number cannot be built.
mkdir -p "$T/repo/scripts"; cp "$ROOT/scripts/update-metadata.py" "$T/repo/scripts/"
cp "$ROOT/mkosi.release-sequence" "$T/repo/"; echo 99.0.0 > "$T/repo/mkosi.version"
if python3 "$T/repo/scripts/update-metadata.py" sequence >/dev/null 2>&1; then echo "FAIL: stale release sequence accepted" >&2; exit 1; fi
echo "ok - packager and client agree on every signed field"
