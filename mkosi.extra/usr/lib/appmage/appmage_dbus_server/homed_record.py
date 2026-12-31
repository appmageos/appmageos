"""How systemd-homed signs a user record. The one place of our code that signs or checks one.

homed ignores a record whose signature it can't confirm, finds the home folder without a record and gives
the account a new UID at the next sign-in. So the signed text has to be homed's own, byte for byte
(user-record-sign.c, sd_json_variant_normalize and sd_json_variant_format):

- without the sections in UNSIGNED, compact, UTF-8 written as it is;
- keys sorted, at every level;
- a list of strings sorted in pairs: homed sorts lists with the code for objects, so the items count as
  key and value. ["render", "users", "audio", "video"] is signed as ["audio", "video", "render", "users"].

A record is also written in this form, so it stays valid if homed stops sorting lists.
user-home-persistence.md "Signed account records"; scripts/check-account-groups.py keeps other code from signing.
"""
import base64
import json
import os
import pathlib
import stat
import subprocess
import tempfile

# Sections systemd excludes from a user record's signature.
UNSIGNED = ("signature", "binding", "status", "secret")

# A record is written but homed does not show it yet: the change may well count already.
UNCONFIRMED = "org.appmage.Root1.Error.ChangeNotConfirmed"


def normal_form(value):
    if isinstance(value, dict):
        return {key: normal_form(value[key]) for key in sorted(value)}
    if isinstance(value, list):
        items = [normal_form(item) for item in value]
        paired = len(items) // 2 * 2
        if all(isinstance(item, str) for item in items[:paired:2]):
            pairs = sorted((items[at:at + 2] for at in range(0, paired, 2)), key=lambda pair: pair[0])
            items = [item for pair in pairs for item in pair] + items[paired:]
        return items
    return value


def canonical(record):
    """The bytes homed signs for RECORD."""
    clean = normal_form({key: value for key, value in record.items() if key not in UNSIGNED})
    return json.dumps(clean, separators=(",", ":"), ensure_ascii=False).encode()


def _openssl(args, payload):
    with tempfile.TemporaryDirectory() as scratch:
        data = pathlib.Path(scratch) / "data"
        data.write_bytes(payload)
        return subprocess.run(["openssl", "pkeyutl", *args, "-rawin", "-in", str(data)],
                              capture_output=True, timeout=15)


def sign(payload, private_key):
    result = _openssl(["-sign", "-inkey", str(private_key)], payload)
    if result.returncode != 0:
        raise RuntimeError("signing failed")
    return base64.b64encode(result.stdout).decode()


def verify(payload, signature_b64, public_key):
    with tempfile.TemporaryDirectory() as scratch:
        signature = pathlib.Path(scratch) / "sig"
        try:
            signature.write_bytes(base64.b64decode(signature_b64, validate=True))
        except ValueError:
            return False
        result = _openssl(["-verify", "-pubin", "-inkey", str(public_key), "-sigfile", str(signature)], payload)
    return result.returncode == 0


def signed(record, private_key, public_key):
    """RECORD in homed's form with a new signature; the unsigned sections stay as they are."""
    payload = canonical(record)
    signature = sign(payload, private_key)
    if not verify(payload, signature, public_key):
        raise RuntimeError("new signature did not verify")
    return {**{key: normal_form(value) if key not in UNSIGNED else value for key, value in record.items()},
            "signature": [{"data": signature, "key": pathlib.Path(public_key).read_text()}]}


def write_private(path, data):
    descriptor, temporary = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        os.fchmod(descriptor, 0o600)
        with os.fdopen(descriptor, "wb") as output:
            descriptor = -1
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
        directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if descriptor >= 0:
            os.close(descriptor)
        pathlib.Path(temporary).unlink(missing_ok=True)


def write_embedded(path, data):
    """Replace the content of the existing record inside a home folder. The person can write in that folder, so
    only a plain file with one name is opened: no link is followed."""
    descriptor = os.open(path, os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    with os.fdopen(descriptor, "wb") as output:
        found = os.fstat(output.fileno())
        if not stat.S_ISREG(found.st_mode) or found.st_nlink != 1:
            raise OSError("not a plain file")
        output.truncate(0)
        output.write(data)
