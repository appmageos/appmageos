"""Machine setting for shared app storage: OS default, admin override, fail closed."""
from __future__ import annotations

import json
import pathlib
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import shared_app_storage as policy  # noqa: E402

SHIPPED = ROOT / "mkosi.extra/usr/share/appmage/shared-app-storage.json"


class SharedAppStorageTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.vendor = pathlib.Path(self.tmp.name) / "vendor.json"
        self.admin = pathlib.Path(self.tmp.name) / "admin.json"
        self.enterContext(patch.object(policy, "VENDOR", self.vendor))
        self.enterContext(patch.object(policy, "ADMIN", self.admin))

    def write(self, path, value):
        path.write_text(value if isinstance(value, str) else json.dumps(value))

    def test_shipped_default_is_valid_and_names_every_provider(self):
        self.enterContext(patch.object(policy, "VENDOR", SHIPPED))
        data = json.loads(SHIPPED.read_text())
        self.assertEqual(set(policy.PROVIDERS), {k for k in data if not k.startswith("_")})
        self.assertEqual(policy.enabled(), {k: data[k] for k in policy.PROVIDERS})

    def test_vendor_default_applies_without_override(self):
        self.write(self.vendor, {"store": True})
        self.assertEqual(policy.enabled(), {"store": True})
        self.assertTrue(policy.is_enabled("store"))
        self.assertFalse(policy.is_enabled("box"))

    def test_admin_overrides_only_named_providers(self):
        self.write(self.vendor, {"store": True})
        self.write(self.admin, {"_why": "no choice made"})
        self.assertEqual(policy.enabled(), {"store": True})
        self.write(self.admin, {"store": False, "_why": "disk audit"})
        self.assertEqual(policy.enabled(), {"store": False})

    def test_missing_or_bad_vendor_file_is_all_off(self):
        self.assertEqual(policy.enabled(), dict.fromkeys(policy.PROVIDERS, False))
        for bad in ("{", "[]", '{"store": "yes"}', '{"wine": true}', "x" * 5000):
            self.write(self.vendor, bad)
            self.assertEqual(policy.enabled(), dict.fromkeys(policy.PROVIDERS, False), bad)

    def test_unreadable_admin_override_is_all_off(self):
        self.write(self.vendor, {"store": True})
        for bad in ("{", '{"store": 1}', '{"unknown": false}'):
            self.write(self.admin, bad)
            self.assertEqual(policy.enabled(), dict.fromkeys(policy.PROVIDERS, False), bad)

    def test_environment_no_longer_switches_providers(self):
        self.write(self.vendor, {"store": False})
        with patch.dict("os.environ", {"APPMAGE_STORE_CONTENT": "1"}):
            self.assertEqual(policy.enabled(), dict.fromkeys(policy.PROVIDERS, False))


if __name__ == "__main__":
    unittest.main()
