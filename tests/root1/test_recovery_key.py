"""This computer's recovery key format (disk-encryption-and-home-storage.md §5.2, §5.8).

recovery_key.py only makes and normalizes systemd's modhex64 recovery keys now. The per-home
homed recovery keys (record fields, hashing, per-account recover) are gone (§10.1): a test here
fails if they come back."""
from __future__ import annotations

import importlib
import pathlib
import sys
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
MODULES = ROOT / "mkosi.extra/usr/lib/appmage"
sys.path.insert(0, str(MODULES))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from dbus_isolation import fake_dbus_module  # noqa: E402

sys.modules.setdefault("dbus", fake_dbus_module())
recovery_key = importlib.import_module("appmage_dbus_server.recovery_key")
users = importlib.import_module("appmage_dbus_server.users")


class KeyFormatTests(unittest.TestCase):
    def test_make_is_systemd_modhex64(self):
        key = recovery_key.make()
        self.assertEqual(len(key), recovery_key.FORMATTED_LENGTH)
        self.assertEqual(len(key), 71)
        groups = key.split("-")
        self.assertEqual([len(g) for g in groups], [8] * 8)
        self.assertTrue(set("".join(groups)) <= set("cbdefghijklnrtuv"))
        self.assertNotEqual(key, recovery_key.make())

    def test_typed_keys_are_normalized_to_the_dashed_lowercase_form(self):
        key = recovery_key.make()
        compact = key.replace("-", "")
        spaced = " ".join(key.split("-"))
        for typed in (key, key.upper(), compact, compact.upper(), spaced, f"  {key}\n", key.replace("-", " - ")):
            self.assertEqual(recovery_key.normalize(typed), key, typed)
            self.assertTrue(recovery_key.is_key(typed))
        for bad in ("", key[:-1], key + "c", key.replace("c", "a", 1) if "c" in key else "a" + key[1:],
                    None, 42, "x" * 300):
            self.assertIsNone(recovery_key.normalize(bad), bad)
            self.assertFalse(recovery_key.is_key(bad))

    def test_only_a_key_made_here_counts_as_generated(self):
        """§5.2: the origin decides about the key derivation, never the length or look of a key."""
        key = recovery_key.make()
        self.assertTrue(recovery_key.is_generated(key))
        typed = "cbdefghi-jklnrtuv-cbdefghi-jklnrtuv-cbdefghi-jklnrtuv-cbdefghi-jklnrtuv"
        self.assertTrue(recovery_key.is_key(typed), "it looks exactly like one of ours")
        for other in (typed, recovery_key.normalize(typed), recovery_key.normalize(key), str(key), f"{key}",
                      key.encode().decode(), key.upper().lower(), None, 71):
            self.assertFalse(recovery_key.is_generated(other), other)


class PerHomeKeysAreGoneTests(unittest.TestCase):
    def test_no_homed_record_key_helpers(self):
        for name in ("add_to_record", "hash_key", "_crypt", "has_recovery_key", "TYPE"):
            self.assertFalse(hasattr(recovery_key, name), name)

    def test_users_has_no_per_home_recover_or_key(self):
        ops = users.UserOperations
        for name in ("recover", "recover_allowed_callers", "recovery_key_for", "grow_home",
                     "home_storage", "auto_disk_size", "first_home_disk_size", "home_space"):
            self.assertFalse(hasattr(ops, name), name)
        self.assertFalse(hasattr(users, "LUKS_RECORD_DEFAULTS"))
        self.assertFalse(hasattr(users, "RECOVERY_KEY_RELATIVE"))


if __name__ == "__main__":
    unittest.main()
