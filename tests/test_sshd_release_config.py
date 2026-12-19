"""A release image's OpenSSH server is stock: no root or password login settings added.

Remote login (Settings > FirewallRpc.setRemoteLogin) turns sshd on, so whatever the image
puts in sshd's configuration is what a release machine exposes. The dev profile's root +
password login lives only in its drop-in (mkosi.profiles/dev/mkosi.extra/etc/ssh/
sshd_config.d/permit-root.conf). mkosi.postinst used to append "PermitRootLogin yes" and
"PasswordAuthentication yes" to /etc/ssh/sshd_config for every profile (found by
it_assert_remote_login in the erase e2e, 2026-12-17).
"""
import pathlib
import re
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
POSTINST = ROOT / "mkosi.postinst"


def ssh_block():
    text = POSTINST.read_text()
    start = text.index("# ── SSH Dev-VM Config")
    end = text.index("# Set appmage as the default Plymouth theme")
    return text[start:end]


class SshdReleaseConfigTest(unittest.TestCase):
    def run_block(self, image_id):
        """Runs the postinst SSH block against a fake /etc (paths rewritten), returns the tree."""
        tmp = pathlib.Path(tempfile.mkdtemp())
        etc = tmp / "etc"
        (etc / "ssh/sshd_config.d").mkdir(parents=True)
        stock = "Include /etc/ssh/sshd_config.d/*.conf\n#PermitRootLogin prohibit-password\n#PasswordAuthentication yes\n"
        (etc / "ssh/sshd_config").write_text(stock)
        (etc / "sudoers").write_text("# %wheel ALL=(ALL:ALL) ALL\n")
        script = ssh_block().replace("/etc/", f"{etc}/")
        subprocess.run(["bash", "-c", script], check=True, env={"IMAGE_ID": image_id, "PATH": "/usr/bin:/bin"}, timeout=30)
        return etc, stock

    def test_release_keeps_the_stock_sshd_config_and_adds_no_drop_in(self):
        etc, stock = self.run_block("appmageos-release")
        self.assertEqual((etc / "ssh/sshd_config").read_text(), stock)
        self.assertEqual(list((etc / "ssh/sshd_config.d").iterdir()), [])

    def test_dev_gets_root_login_only_through_the_drop_in(self):
        etc, stock = self.run_block("appmageos-dev")
        self.assertEqual((etc / "ssh/sshd_config").read_text(), stock)
        self.assertIn("PermitRootLogin yes", (etc / "ssh/sshd_config.d/permit-root.conf").read_text())

    def test_nothing_in_the_build_writes_into_sshd_config_itself(self):
        for path in (POSTINST, *sorted(ROOT.glob("mkosi.*.chroot")), ROOT / "scripts/build-os.sh"):
            if not path.is_file():
                continue
            for number, line in enumerate(path.read_text().splitlines(), 1):
                if re.search(r"(>>?|sed\s+-i\b.*)\s*\S*/etc/ssh/sshd_config(\s|$|\")", line):
                    self.fail(f"{path.name}:{number} edits sshd_config itself: {line.strip()}")


if __name__ == "__main__":
    unittest.main()
