"""The kernel baseline of the image, and who can open a virtual machine's display.

privilege-elevation-and-root-execution.md, "Kernel baseline" and "Sockets"."""
import pathlib
import re
import shutil
import socket
import stat
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
BASELINE = {
    "kernel.yama.ptrace_scope": "1", "kernel.kptr_restrict": "2", "kernel.dmesg_restrict": "1",
    "kernel.unprivileged_bpf_disabled": "1", "net.core.bpf_jit_harden": "2", "kernel.kexec_load_disabled": "1",
    "fs.protected_symlinks": "1", "fs.protected_hardlinks": "1", "fs.protected_fifos": "2", "fs.protected_regular": "2",
}
FOLDERS = ("usr/lib/sysctl.d", "etc/sysctl.d", "usr/share/factory/etc/sysctl.d", "usr/local/lib/sysctl.d")


def settings(path):
    return dict(re.findall(r"^\s*-?([\w./-]+)\s*=\s*(\S+)", path.read_text(), re.M))


class KernelBaseline(unittest.TestCase):
    def test_every_setting_is_in_the_image(self):
        self.assertEqual(settings(ROOT / "mkosi.extra/usr/lib/sysctl.d/60-appmage-hardening.conf"), BASELINE)

    def test_no_other_file_of_the_image_changes_one(self):
        for tree in (ROOT / "mkosi.extra", *(ROOT / "mkosi.profiles").glob("*/mkosi.extra")):
            for folder in FOLDERS:
                for path in (tree / folder).glob("*.conf"):
                    if path.name != "60-appmage-hardening.conf":
                        self.assertFalse(set(settings(path)) & set(BASELINE), path)


def system_units():
    """The image's own system units: the overlay's, and those the install script puts beside them."""
    for folder in ("usr/lib/systemd/system", "etc/systemd/system"):
        yield from (ROOT / "mkosi.extra" / folder).glob("*.service")
    script = (ROOT / "scripts/install-user-session-server.sh").read_text()
    names = set(re.findall(r'/([\w@.-]+\.service)" "\$root/usr/lib/systemd/system/', script))
    found = [path for path in (ROOT / "subsystems").glob("web-runtime/apps/*/**/*.service")
             if path.name in names and "node_modules" not in path.parts]
    assert {path.name for path in found} == names, names
    yield from found


class RootServices(unittest.TestCase):
    def test_a_service_that_stays_running_as_root_says_why(self):
        silent = []
        for path in system_units():
            text = path.read_text()
            user = re.search(r"^User=(.+)$", text, re.M)
            own_account = re.search(r"^DynamicUser=yes", text, re.M) or (user and user.group(1).strip() not in ("root", "0"))
            stays = re.search(r"^ExecStart=.", text, re.M) and not re.search(r"^Type=oneshot", text, re.M)
            if stays and not own_account and not re.search(r"^# runs-as-root: \S", text, re.M):
                silent.append(path.name)
        self.assertEqual([], silent, "give it a User=, or a '# runs-as-root: <reason>' line")


class Passwords(unittest.TestCase):
    def test_no_sign_in_accepts_an_empty_password(self):
        trees = (ROOT / "mkosi.extra", *(ROOT / "mkosi.profiles").glob("*/mkosi.extra"))
        for path in (p for tree in trees for p in tree.glob("**/pam.d/*") if p.is_file()):
            rules = [line for line in path.read_text().splitlines() if not line.lstrip().startswith("#")]
            self.assertNotIn("nullok", "\n".join(rules), path)


class DisplaySockets(unittest.TestCase):
    def test_only_the_accounts_that_manage_machines_reach_a_display(self):
        with tempfile.TemporaryDirectory(dir="/tmp") as name:
            root = pathlib.Path(name) / "incus"
            machine = root / "vm"
            machine.mkdir(parents=True, mode=0o700)
            other = machine / "qemu.monitor"
            sockets = []
            for path, mode in ((machine / "qemu.spice", 0o666), (other, 0o600)):
                listener = socket.socket(socket.AF_UNIX)
                self.addCleanup(listener.close)
                listener.bind(str(path))
                path.chmod(mode)
                sockets.append(listener)
            tools = pathlib.Path(name) / "bin"
            tools.mkdir()
            # The real tool reports later changes; here it reports one and ends.
            (tools / "inotifywait").write_text(f"#!/bin/sh\nchmod 0666 '{machine}/qemu.spice'\necho '{machine}/qemu.spice'\n")
            (tools / "setfacl").write_text(f"#!/bin/sh\necho \"$@\" >> '{name}/granted'\n")
            for tool in tools.iterdir():
                tool.chmod(0o755)
            subprocess.run([shutil.which("bash"), ROOT / "mkosi.extra/usr/lib/appmage/appmage-incus-permission-watch", root],
                           env={"PATH": f"{tools}:/usr/bin:/bin"}, check=True, timeout=30)
            modes = {p.name: stat.S_IMODE(p.stat().st_mode) for p in (machine, machine / "qemu.spice", other)}
            granted = set(re.findall(r"g:([\w-]+):", (pathlib.Path(name) / "granted").read_text()))
        self.assertEqual({"incus-admin"}, granted)  # members of 'incus' have machines of their own, not these
        self.assertEqual(modes, {"vm": 0o750, "qemu.spice": 0o660, "qemu.monitor": 0o600})

    def test_what_incus_makes_inherits_nothing_for_everybody_else(self):
        acl = (ROOT / "mkosi.extra/usr/lib/tmpfiles.d/appmage-incus.conf").read_text()
        self.assertIn("d:other::---", acl)
        self.assertEqual({"incus-admin"}, set(re.findall(r"group:([\w-]+):", acl)))
        self.assertNotRegex(acl, r"(?m)^a\+")  # replaces the wider list of a system that is running


class NamesOnTheNetwork(unittest.TestCase):
    def test_no_computer_of_the_network_can_answer_for_a_missing_name(self):
        etc = pathlib.Path(__file__).resolve().parents[1] / "mkosi.extra/etc/systemd"
        settings = [line for path in [*etc.glob("resolved.conf.d/*.conf"), *etc.glob("network/*.network")]
                    for line in path.read_text().splitlines() if line.startswith("LLMNR=")]
        self.assertEqual(set(settings), {"LLMNR=no"})
        self.assertIn("LLMNR=no", (etc / "resolved.conf.d/30-appmage-no-llmnr.conf").read_text())


if __name__ == "__main__":
    unittest.main()
