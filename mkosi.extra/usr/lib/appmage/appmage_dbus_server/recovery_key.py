"""This computer's recovery key: systemd's "modhex64" recovery-key format.

The same format systemd-cryptenroll --recovery-key writes (src/shared/recovery-key.c): 32 random
bytes in modhex (alphabet "cbdefghijklnrtuv", two characters a byte), eight groups of eight joined
by dashes (71 characters). The installer enrolls it in /var's LUKS2 keyslot 0 with a
systemd-recovery token (disk-encryption-and-home-storage.md §5.2), and Root1's disk_protection.py
shows, checks and replaces it. Every key a person types is normalized here first. A key is never
logged.

The same format is used for a backup plan's recovery passphrase (a restic key), so a person meets
one kind of recovery key everywhere.
"""

import secrets

MODHEX = "cbdefghijklnrtuv"
RAW_BYTES = 32
GROUP = 8
FORMATTED_LENGTH = RAW_BYTES * 2 + (RAW_BYTES * 2 // GROUP - 1)  # 71


class GeneratedKey(str):
    """A key this computer made itself from 256 random bits; only make() creates one. A keyslot for it needs no
    costly key derivation (disk-encryption-and-home-storage.md §5.2). Where a key comes from is the only thing
    that says so, never its length or look: a typed, stored or copied key is an ordinary str and keeps
    cryptsetup's defaults (argon2id)."""


def is_generated(key):
    return isinstance(key, GeneratedKey)


def make():
    """A new recovery key: 256 random bits, dashed modhex."""
    raw = secrets.token_bytes(RAW_BYTES)
    text = "".join(MODHEX[b >> 4] + MODHEX[b & 0xF] for b in raw)
    return GeneratedKey("-".join(text[i:i + GROUP] for i in range(0, len(text), GROUP)))


def normalize(value):
    """The dashed lowercase form of a typed key, or None when it is not one.
    Accepts upper case, missing dashes and spaces between groups (people
    copy keys from paper and from mail)."""
    if not isinstance(value, str) or len(value) > 256:
        return None
    compact = "".join(ch for ch in value.lower() if ch not in " -\t\r\n")
    if len(compact) != RAW_BYTES * 2 or any(ch not in MODHEX for ch in compact):
        return None
    return "-".join(compact[i:i + GROUP] for i in range(0, len(compact), GROUP))


def is_key(value):
    return normalize(value) is not None
