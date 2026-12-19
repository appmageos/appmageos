"""Encryption is off by default in 0.3.0. The daemon encrypts only when
the profile asks for it: on a 0.3.0 test laptop the drive asked for a recovery key nobody had kept."""
import json
import unittest
from unittest import mock

from tests.installer_test_support import load_installer

MODULE = load_installer("appmage_installerd_encryption_default")


class EncryptionDefault(unittest.TestCase):
    def requested(self, profile):
        service = object.__new__(MODULE.InstallerService)
        service.tpm = lambda: {"present": True, "working": True}
        with mock.patch.object(MODULE.disk_protection, "plan_encryption", side_effect=lambda tpm, **kw: kw["requested"]):
            return service.encryption_for(profile, "erase-install")

    def test_off_unless_the_profile_asks(self):
        self.assertFalse(self.requested(json.dumps({})))
        self.assertFalse(self.requested(json.dumps({"encrypt": False})))
        self.assertFalse(self.requested("not json"))
        self.assertFalse(self.requested(json.dumps({"encrypt": "yes"})), "only a real true turns it on")
        self.assertTrue(self.requested(json.dumps({"encrypt": True})))


if __name__ == "__main__":
    unittest.main()
