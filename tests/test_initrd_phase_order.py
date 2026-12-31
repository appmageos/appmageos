"""The initrd's order is fixed: decide how var is unlocked, extend PCR 11, then use var.

Spec: project/docs/architecture/specs/disk-encryption-and-home-storage.md §5.3. The first class reads
every unit and script of the initrd tree, so a new step can't use var too early; the second runs the
unlock script with stub tools.
"""
import os
import pathlib
import re
import signal
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
import appmage_disk_protection as disk  # noqa: E402

TREE = ROOT / "mkosi.initrd.include/mkosi.extra"
UNLOCK = TREE / "usr/lib/appmage/appmage-initrd-var-unlock"
UNLOCK_UNIT = "appmage-initrd-var-unlock.service"
# Reading or running anything of var, or of the installed system with var's /etc in place.
USES_VAR = re.compile(r"\bchroot\b|\bmount\b[^\n]*(?:\$backing|\$sysroot/(?:var|etc)|source_device|partlabel/var)")
UUID = "0f1e2d3c-1111-2222-3333-444455556666"


def code(path):
    return "\n".join(line for line in path.read_text().splitlines() if not line.lstrip().startswith("#"))


class Order(unittest.TestCase):
    def units(self):
        for unit in sorted((TREE / "usr/lib/systemd/system").glob("*.service")):
            text = unit.read_text()
            for command in re.findall(r"^ExecStart\w*=[-+!@:]*(\S+)", text, re.M):
                script = TREE / command.lstrip("/")
                if script.is_file():
                    yield unit.name, text, script

    def test_every_step_that_uses_var_waits_for_the_decision(self):
        users = [(name, text) for name, text, script in self.units() if USES_VAR.search(code(script))]
        self.assertIn("appmage-initrd-etc-setup.service", [name for name, _ in users])
        unlock = (TREE / "usr/lib/systemd/system" / UNLOCK_UNIT).read_text()
        for name, text in users:
            after = " ".join(re.findall(r"^After=(.*)$", text, re.M)).split()
            before = " ".join(re.findall(r"^Before=(.*)$", unlock, re.M)).split()
            required = " ".join(re.findall(r"^Requires=(.*)$", text, re.M) + re.findall(r"^RequiredBy=(.*)$", unlock, re.M)).split()
            self.assertTrue(UNLOCK_UNIT in after or name in before, f"{name} is not ordered after {UNLOCK_UNIT}")
            self.assertTrue(UNLOCK_UNIT in required or name in required, f"{name} does not require {UNLOCK_UNIT}")
        self.assertNotRegex(code(UNLOCK), USES_VAR)

    def test_the_booted_systems_signed_policy_covers_the_new_phase(self):
        ukify = (ROOT / "scripts/mkosi-tools/ukify").read_text()
        self.assertIn('("enter-initrd", "var-decided", "leave-initrd", "sysinit", "ready")', ukify)
        self.assertIn("DECIDED_PHASE=var-decided", UNLOCK.read_text())


class Unlock(unittest.TestCase):
    def setUp(self):
        self.work = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.bin, self.efi = self.work / "bin", self.work / "efivars"
        self.bin.mkdir()
        self.efi.mkdir()
        (self.work / "tpmrm0").touch()
        (self.efi / f"StubDevicePartUUID-{disk.LOADER_GUID}").write_bytes(b"\6\0\0\0" + (UUID.upper() + "\0").encode("utf-16-le"))

    def tearDown(self):
        """No program of the unlock script outlives it: its message loop once ran on for ever on every test machine."""
        ends = time.monotonic() + 2
        while (left := self.left_running()) and time.monotonic() < ends:
            time.sleep(0.05)
        for pid in left:
            os.kill(pid, signal.SIGKILL)
        self.assertEqual(left, [], "still running after the script ended")

    def left_running(self):
        found = []
        for entry in pathlib.Path("/proc").glob("[0-9]*/cmdline"):
            try:
                if str(self.work).encode() in entry.read_bytes():
                    found.append(int(entry.parent.name))
            except OSError:
                pass  # it ended meanwhile
        return found

    def run_main(self, fs_type="crypto_LUKS", tpm=True, measured="yes", var=True, pcrextend_rc=0):
        log = self.work / "log"
        log.unlink(missing_ok=True)
        (self.work / "decided").unlink(missing_ok=True)
        say = lambda name, rest="": (self.bin / name).write_text(f'#!/usr/bin/env bash\necho "{name} $*" >> {log}\n{rest}\n')  # noqa: E731
        say("systemd-cryptsetup", f"exit {0 if tpm else 1}")
        say("pcrextend", f"exit {pcrextend_rc}")
        say("systemctl", f"echo {measured}")
        say("blkid", f"echo {fs_type}")
        say("cryptsetup", 'echo \'{"tokens":{"0":{"type":"systemd-tpm2"}}}\'')
        for name in self.bin.iterdir():
            name.chmod(0o755)
        overrides = f"""
source "{UNLOCK}"
RESULT={self.work}/result; DEVICE_FILE={self.work}/device; MAPPER_NAME=appmage-test-none; TPM_WAIT_S=1
install() {{ :; }}; mark() {{ :; }}; ensure_enter_initrd_measured() {{ :; }}
resolve_var() {{ {'echo /dev/vdb3' if var else 'return 1'}; }}
ask_recovery_key() {{ echo "ask-recovery-key" >> {log}; }}
splash_message() {{ echo "message $1" >> {log}; }}
sleep() {{ [[ $1 == 30 ]] && {{ until grep -q ^message {log}; do command sleep 0.05; done; exit 7; }}; command sleep "$1"; }}
main
"""
        result = subprocess.run(["bash", "-c", overrides], capture_output=True, text=True, timeout=30, env={
            **os.environ, "PATH": f"{self.bin}:{os.environ['PATH']}", "APPMAGE_EFIVARS": str(self.efi),
            "APPMAGE_PCREXTEND": str(self.bin / "pcrextend"), "APPMAGE_DECIDED_MARKER": str(self.work / "decided"),
            "APPMAGE_TPM_DEVICE": str(self.work / "tpmrm0"),
            "APPMAGE_UNLOCK_STRINGS": str(TREE / "usr/lib/appmage/var-unlock-strings.tsv")})
        steps = [line for line in log.read_text().splitlines()
                 if line.startswith(("systemd-cryptsetup", "pcrextend", "ask", "message"))] if log.exists() else []
        return result.returncode, steps

    CLOSED = "pcrextend --graceful var-decided"

    def test_the_slot_closes_after_the_unlock_and_before_the_question(self):
        rc, steps = self.run_main()
        self.assertEqual((rc, len(steps), steps[-1]), (0, 2, self.CLOSED))
        self.assertIn("systemd-cryptsetup attach", steps[0])
        rc, steps = self.run_main(tpm=False)
        self.assertEqual((rc, steps[1:]), (0, [self.CLOSED, "ask-recovery-key"]))

    def test_an_unprotected_or_live_system_starts_with_the_slot_closed(self):
        for case in ({"fs_type": "btrfs"}, {"var": False}, {"fs_type": "btrfs", "pcrextend_rc": 1}):
            self.assertEqual(self.run_main(**case), (0, [self.CLOSED]), case)
        self.assertEqual(self.run_main(fs_type="btrfs", measured="no"), (0, []))
        (self.work / "tpmrm0").unlink()
        self.assertEqual(self.run_main(fs_type="btrfs"), (0, []), "a TPM that never appears does not stop the start")

    def test_a_protected_install_never_continues_with_another_var(self):
        self.assertTrue(disk.remember_encrypted_install("es_ES.UTF-8", self.efi))
        self.assertFalse(disk.remember_encrypted_install("es", self.efi), "written once")
        for case in ({"fs_type": "btrfs"}, {"fs_type": ""}, {"var": False}):
            rc, steps = self.run_main(**case)
            self.assertEqual((rc, steps[0]), (7, self.CLOSED), case)
            self.assertIn("Falta el almacenamiento cifrado", steps[1])
            self.assertFalse((self.work / "result").exists())
        self.assertEqual(self.run_main()[0], 0, "its own encrypted var starts as before")

    def messages(self, body):
        """What the splash is told while `body` runs in the real script."""
        log = self.work / "log"
        log.unlink(missing_ok=True)
        subprocess.run(["bash", "-c", f"""
source "{UNLOCK}"
MAPPER_NAME=appmage-test-none; TPM_WAIT_S=1; TPM_ATTACH_S=1; MESSAGE_S=0.1
ensure_enter_initrd_measured() {{ :; }}; has_tpm2_token() {{ :; }}; prompt_language() {{ echo "${{TEST_LANGUAGE:-en}}"; }}
splash_message() {{ printf '%s\\0' "$1" >> {log}; }}
systemd-ask-password() {{ sleep 1; echo {'-'.join(['cbdefghi'] * 8)}; }}
{body}
"""], check=True, capture_output=True, timeout=30, env={**os.environ, "PATH": f"{self.bin}:{os.environ['PATH']}",
            "APPMAGE_TPM_DEVICE": str(self.work / "tpmrm0"), "TEST_LANGUAGE": "ta",
            "APPMAGE_UNLOCK_STRINGS": str(TREE / "usr/lib/appmage/var-unlock-strings.tsv")})
        return log.read_text().split("\0")[:-1]

    def test_the_question_says_when_the_security_chip_did_not_answer(self):
        script = self.bin / "systemd-cryptsetup"
        for attach, first in (("exec sleep 20", "பாதுகாப்புச் சிப் உரிய நேரத்தில்"), ("exit 1", "இயக்ககம் தானாகத் திறக்கவில்லை")):
            script.write_text(f"#!/usr/bin/env bash\n{attach}\n")
            script.chmod(0o755)
            shown = self.messages("open_with_key() { :; }; try_tpm2 /dev/vdb3 || ask_recovery_key /dev/vdb3")
            self.assertIn(first, shown[0])
            self.assertTrue(any("64" in text for text in shown), "a long text is shown in turn, whole")
            self.assertTrue(all(len(text.encode()) <= 255 and "\\n" not in text for text in shown))
            self.assertEqual(shown[-1], "", "nothing is left on the screen after the key")

    def test_a_chip_the_kernel_got_no_answer_from_is_told_apart_from_a_computer_without_one(self):
        (self.work / "tpmrm0").unlink()
        for table, first in ((True, "பாதுகாப்புச் சிப் உரிய நேரத்தில்"), (False, "இயக்ககம் தானாகத் திறக்கவில்லை")):
            (self.work / "TPM2").touch() if table else (self.work / "TPM2").unlink(missing_ok=True)
            shown = self.messages(f"ACPI_TPM2={self.work}/TPM2; open_with_key() {{ :; }}; try_tpm2 /dev/vdb3 || ask_recovery_key /dev/vdb3")
            self.assertIn(first, shown[0])

    def test_a_wrong_key_is_said_first_and_the_help_comes_back(self):
        shown = self.messages("tries=0; open_with_key() { (( tries++ )) && return 0; return 2; }; HELP=help; ask_recovery_key /dev/vdb3")
        wrong = next(i for i, text in enumerate(shown) if "வேலை செய்யவில்லை" in text)
        self.assertIn("தானாகத் திறக்கவில்லை", shown[wrong + 1])

    def test_other_disks_and_a_new_unprotected_install_are_not_refused(self):
        disk.remember_encrypted_install("en", self.efi)
        stub = self.efi / f"StubDevicePartUUID-{disk.LOADER_GUID}"
        own = stub.read_bytes()
        stub.write_bytes(b"\6\0\0\0" + "99999999-1111-2222-3333-444455556666\0".encode("utf-16-le"))
        self.assertEqual(self.run_main(fs_type="btrfs")[0], 0, "a live stick on this computer")
        stub.write_bytes(own)
        disk.forget_encrypted_installs([UUID.upper(), "no-such-partition"], self.efi)
        self.assertEqual(self.run_main(fs_type="btrfs")[0], 0, "reinstalled without encryption")


if __name__ == "__main__":
    unittest.main()
