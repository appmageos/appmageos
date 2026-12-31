"""The one verifier for what root downloads and then installs, merges or boots.

A signed document is JSON with a detached ``<file>.sig`` (ECDSA P-384 over SHA-384, DER) made by
``scripts/lib/release-signing.sh`` with the update key. ``verify`` checks the signature against the
keys inside the verity-protected image, then what the document says it is for, and only then returns
its content. The hashes in the returned document are what downloaded files are compared with. The
address a file came from is never part of the decision.

``verify_package`` does the same for an app package, whose description is signed by its publisher (or
by the App Center for that app) with ed25519 and names its own key.

Rule: project/docs/architecture/specs/release-engineering.md, "What the client checks".
``scripts/check-root-downloads.py`` fails the build on a root download that does not end here.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import math
import os
import pathlib
import re
import subprocess
import tempfile
import time
from datetime import datetime

# A key rotation ships the new key beside the old one (release-engineering.md §7).
TRUSTED_KEYS_DIR = pathlib.Path("/usr/lib/appmage/update/trusted-keys")
# Written by build-os.sh into development images only, and read on development images only:
# extensions and container images built on a developer's machine are signed with that machine's own key.
DEVELOPMENT_KEYS_DIR = pathlib.Path("/usr/lib/appmage/update/development-keys")
DEV_MODE_MARKER = pathlib.Path("/usr/lib/appmage/development-mode")
# {"releaseSequence": n, "version": ..., "channel": ..., "builtAt": ...}, written by build-os.sh.
IMAGE_RELEASE_FILE = pathlib.Path("/usr/lib/appmage/release.json")

PRODUCT = "AppMageOS"
_TEXT, _TIME, _SEQUENCE, _TABLE = "text", "time", "sequence", "table"
_COMMON = {"product": _TEXT, "kind": _TEXT, "channel": _TEXT, "profile": _TEXT, "architecture": _TEXT,
           "releaseSequence": _SEQUENCE, "issuedAt": _TIME}
# What each kind of document must carry. scripts/test/signed-artifact-fields.test.sh packages one of
# each and compares the fields. A release manifest has no expiry of its own: it is only ever accepted
# through the hash in a channel pointer that has one.
FIELDS = {
    "os-channel": {**_COMMON, "expiresAt": _TIME, "version": _TEXT, "manifest": _TEXT, "manifestSha256": _TEXT},
    "os-manifest": {**_COMMON, "version": _TEXT, "roothash": _TEXT, "root": _TABLE, "verity": _TABLE, "uki": _TABLE},
    "extension": {**_COMMON, "expiresAt": _TIME, "subsystem": _TEXT, "artifacts": _TABLE},
    "container-image": {**_COMMON, "expiresAt": _TIME, "version": _TEXT, "fingerprint": _TEXT, "artifacts": _TABLE},
}


class SignedArtifactError(RuntimeError):
    """code: ``verify`` (not signed by us, or not for this computer), ``stale`` (past its expiry, or
    from the future: the clock here is behind),
    ``older`` (below the floor)."""

    def __init__(self, message, code="verify"):
        super().__init__(message)
        self.code = code


def image_release():
    """What this image says about itself; empty for an image built before 0.3.1."""
    try:
        record = json.loads(IMAGE_RELEASE_FILE.read_text(encoding="utf-8"))
        return record if isinstance(record, dict) else {}
    except (OSError, ValueError):
        return {}


def image_sequence():
    value = image_release().get("releaseSequence")
    return value if type(value) is int and value > 0 else 0


def _time(value):
    moment = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    if moment.tzinfo is None:
        raise ValueError("a time without a zone")
    return moment.timestamp()


def _now():
    """The clock, but never before the image was built: a computer whose clock lost power still
    checks an expiry against a time that has certainly passed."""
    try:
        return max(time.time(), _time(image_release()["builtAt"]))
    except (KeyError, ValueError):
        return time.time()


def _from_the_future(moment):
    """Issued later than now, with a day for clocks that differ. A clock from before the image was built is
    lost and says nothing, so it is not used for this."""
    now = time.time()
    lost = _now() - now > 1
    return not lost and moment > now + 86400


def _keys(kind):
    folders = [TRUSTED_KEYS_DIR]
    if kind in ("extension", "container-image") and DEV_MODE_MARKER.exists():
        folders.append(DEVELOPMENT_KEYS_DIR)
    found = []
    for folder in folders:
        try:
            found += sorted(p for p in folder.glob("*.pem") if p.is_file())
        except OSError:
            continue
    return found


def check_signature(payload, sig, kind="os-channel"):
    """Fail closed unless <sig> is a valid signature of <payload> by a trusted key. Returns its name."""
    keys = _keys(kind)
    if not keys:
        raise RuntimeError("no update trust anchor on this system")
    try:
        empty = pathlib.Path(sig).stat().st_size == 0
    except OSError:
        empty = True
    if not empty:
        for key in keys:
            # openssl prints exactly "Verified OK" and exits 0 only for a good signature by this key.
            result = subprocess.run(["openssl", "dgst", "-sha384", "-verify", str(key), "-signature", str(sig),
                                     str(payload)], capture_output=True, text=True, timeout=30)
            if result.returncode == 0 and result.stdout.strip() == "Verified OK":
                return key.name
    raise SignedArtifactError("update signature is not valid")


def _check_field(document, name, shape):
    value = document.get(name)
    if shape == _SEQUENCE:
        good = type(value) is int and value > 0
    elif shape == _TABLE:
        good = isinstance(value, dict) and bool(value)
    else:
        good = isinstance(value, str) and bool(value)
        if good and shape == _TIME:
            try:
                _time(value)
            except ValueError:
                good = False
    if not good:
        raise SignedArtifactError(f"signed information has no valid {name}")


def verify(payload, sig, kind, *, floor=0, **expected):
    """The content of a signed document of ``kind``, or SignedArtifactError.

    ``floor``: the lowest releaseSequence accepted. ``expected``: further fields that must have
    exactly these values (``subsystem="x"``, ``version="0.3.1"``)."""
    fields = FIELDS[kind]
    check_signature(payload, sig, kind)
    try:
        document = json.loads(pathlib.Path(payload).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise SignedArtifactError("signed information is not readable") from None
    if not isinstance(document, dict):
        raise SignedArtifactError("signed information is not readable")
    # First, so that a pointer to an old release, whatever it carries, reads as "nothing newer".
    sequence = document.get("releaseSequence")
    if type(sequence) is int and sequence < floor:
        raise SignedArtifactError("signed information is older than what this computer has", "older")
    for name, shape in fields.items():
        _check_field(document, name, shape)
    wanted = {"product": PRODUCT, "kind": kind, "profile": "release", "architecture": os.uname().machine,
              "channel": image_release().get("channel") or "stable", **expected}
    for name, value in wanted.items():
        if document.get(name) != value:
            raise SignedArtifactError(f"signed information is for another {name}")
    if "expiresAt" in fields and _time(document["expiresAt"]) <= _now():
        raise SignedArtifactError("signed information is out of date", "stale")
    if _from_the_future(_time(document["issuedAt"])):
        raise SignedArtifactError("signed information is from the future", "stale")
    return document


# App packages ------------------------------------------------------------------------------------

PACKAGE_CONTEXT = b"appmage-package:v1\n"  # creations/AppImage.js SIGNING_CONTEXT
_ED25519_SPKI = bytes.fromhex("302a300506032b6570032100")


def _js_number(value):
    """A number as JavaScript writes it: the signature covers those characters."""
    try:
        value = float(value)
    except OverflowError:
        value = math.inf
    if not math.isfinite(value):
        raise ValueError("a number that is not finite")
    if value == 0:
        return "0"
    sign, digits, exponent = re.fullmatch(r"(-?)(\d(?:\.\d+)?)e([+-]\d+)", _shortest(value)).groups()
    digits, point = digits.replace(".", ""), int(exponent) + 1
    if len(digits) <= point <= 21:
        text = digits + "0" * (point - len(digits))
    elif 0 < point <= 21:
        text = f"{digits[:point]}.{digits[point:]}"
    elif -6 < point <= 0:
        text = "0." + "0" * -point + digits
    else:
        text = digits[0] + (f".{digits[1:]}" if digits[1:] else "") + f"e{point - 1:+d}"
    return sign + text


def _shortest(value):
    """The shortest digits that read back as VALUE, in the form 1.5e+01."""
    return next(text for text in (f"{value:.{places}e}" for places in range(17)) if float(text) == value)


def canonical(value):
    """The bytes a package signature covers: creations/AppImage.js canonical()."""
    if isinstance(value, dict):
        keys = sorted(value, key=lambda key: key.encode("utf-16-be", "surrogatepass"))
        return "{" + ",".join(f"{canonical(key)}:{canonical(value[key])}" for key in keys) + "}"
    if isinstance(value, list):
        return "[" + ",".join(map(canonical, value)) + "]"
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return _js_number(value)
    return json.dumps(value, ensure_ascii=False)


def _check_publisher_signature(body, signature):
    try:
        raw = base64.b64decode(body["publisher"]["key"], validate=True)
        signed = base64.b64decode(signature, validate=True)
        content = PACKAGE_CONTEXT + canonical(body).encode("utf-8")
        named = body["publisher"]["keyId"]
    except (KeyError, TypeError, ValueError, RecursionError, binascii.Error):
        raise SignedArtifactError("the package signature is not readable") from None
    if len(raw) != 32 or len(signed) != 64 or hashlib.sha256(raw).hexdigest()[:32] != named:
        raise SignedArtifactError("the package names a key it is not signed with")
    with tempfile.TemporaryDirectory(prefix="appmage-package-") as folder:
        key, sig, text = (pathlib.Path(folder) / name for name in ("key", "sig", "body"))
        key.write_bytes(_ED25519_SPKI + raw)
        sig.write_bytes(signed)
        text.write_bytes(content)
        result = subprocess.run(["openssl", "pkeyutl", "-verify", "-pubin", "-keyform", "DER", "-inkey", str(key), "-rawin",
                                 "-in", str(text), "-sigfile", str(sig)], capture_output=True, text=True, timeout=60)
    if result.returncode != 0 or "Signature Verified Successfully" not in result.stdout:
        raise SignedArtifactError("the package signature is not valid")


def verify_package(envelope, *, allow_unsigned=False, **expected):
    """The signed description in an app package's envelope (bytes), or SignedArtifactError.

    ``expected``: fields that must have exactly these values (``id="local.me.Water"``). A description
    that names a publisher or carries a signature is always checked; ``allow_unsigned`` accepts only
    one with neither."""
    try:
        document = json.loads(envelope)
        body, signature = document["body"], document.get("signature")
        if not isinstance(body, dict):
            raise ValueError
    except (KeyError, TypeError, ValueError, AttributeError, RecursionError):
        raise SignedArtifactError("the package description is not readable") from None
    if signature is not None or body.get("publisher") is not None or not allow_unsigned:
        _check_publisher_signature(body, signature)
    for name, value in expected.items():
        if body.get(name) != value:
            raise SignedArtifactError(f"the package is for another {name}")
    return body
