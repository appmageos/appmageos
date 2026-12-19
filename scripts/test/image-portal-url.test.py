"""The portal URL an image is built with (scripts/lib/image-portal-url.sh, used by
build-os.sh to write /etc/appmage/endpoints.env). On the machine, OSSupernet.getPortalUrl()
stays the only resolver; this is only the image's baked value (osportal-url-resolution.md)."""
import pathlib
import subprocess
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
LIB = ROOT / "scripts/lib/image-portal-url.sh"


def resolve(profile, explicit=""):
    return subprocess.run(["bash", "-c", 'source "$1"; image_portal_url "$2" "$3"', "_", str(LIB), profile, explicit],
                          capture_output=True, text=True, timeout=10)


class ImagePortalUrl(unittest.TestCase):
    def test_dev_images_default_to_the_dev_portals_https_origin(self):
        # The origin the dev portal signs people in on: a viewer opened on any other origin
        # (http://os-dev...:4035) has no session there.
        r = resolve("dev")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout, "https://osportal-dev.appmage.online\n")

    def test_distributable_images_default_to_the_public_portal(self):
        for profile in ("prod", "live", "release"):
            self.assertEqual(resolve(profile).stdout, "https://os.appmage.online\n", profile)

    def test_explicit_urls(self):
        self.assertEqual(resolve("dev", "http://os-dev.appmage.online:4035").stdout, "http://os-dev.appmage.online:4035\n")
        self.assertEqual(resolve("prod", "https://portal.example.org").stdout, "https://portal.example.org\n")
        for bad in ("http://example.org", "ftp://x", "javascript:alert(1)"):
            r = resolve("dev", bad)
            self.assertEqual(r.returncode, 2, bad)
            self.assertEqual(r.stdout, "")

    def test_build_os_uses_the_library_and_has_no_default_of_its_own(self):
        src = (ROOT / "scripts/build-os.sh").read_text()
        self.assertIn("image-portal-url.sh", src)
        self.assertNotIn("os-dev.appmage.online:4035", src)
        self.assertNotIn('APPMAGE_IMAGE_PORTAL_URL="https://os.appmage.online"', src)


if __name__ == "__main__":
    unittest.main()
