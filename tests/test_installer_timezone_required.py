"""A plan needs a time zone: the installer no longer preselects one from the
language or keyboard alone, so appmage-installerd must refuse a profile without one, as it refuses
any zone that is not a file under /usr/share/zoneinfo."""
import json
import unittest

from tests.installer_test_support import load_installer

INSTALLER = load_installer("appmage_installerd_timezone_required")
PROFILE = {"fullName": "Meera", "username": "meera", "computerName": "meera-pc",
           "language": "en_US.UTF-8", "keyboard": "us", "timezone": "UTC", "password": "x" * 12}


class TimezoneRequired(unittest.TestCase):
    def test_an_empty_or_blank_time_zone_is_refused(self):
        for zone in ("", "   ", "/", ".", "Etc/", "../zoneinfo"):
            with self.subTest(zone=zone), self.assertRaises(INSTALLER.ProfileError) as caught:
                INSTALLER.validated_profile(json.dumps({**PROFILE, "timezone": zone}), require_password=True)
            self.assertEqual(caught.exception.code, "TIMEZONE_INVALID")

    def test_a_missing_time_zone_is_an_incomplete_profile(self):
        profile = {key: value for key, value in PROFILE.items() if key != "timezone"}
        with self.assertRaises(INSTALLER.ProfileError) as caught:
            INSTALLER.validated_profile(json.dumps(profile), require_password=True)
        self.assertEqual(caught.exception.code, "PROFILE_INCOMPLETE")

    def test_a_real_zone_is_kept(self):
        public, _ = INSTALLER.validated_profile(json.dumps(PROFILE), require_password=True)
        self.assertEqual(public["timezone"], "UTC")


if __name__ == "__main__":
    unittest.main()
