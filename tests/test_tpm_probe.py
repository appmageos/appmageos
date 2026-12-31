"""The second look for a security chip that was too slow for the kernel's first one (appmage-initrd-tpm-probe)."""
import os
import pathlib
import re
import subprocess
import tempfile
import threading
import time
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
INITRD = ROOT / "mkosi.initrd.include/mkosi.extra/usr/lib"
SCRIPT = INITRD / "appmage/appmage-initrd-tpm-probe"
UNITS = INITRD / "systemd/system"
SYSTEM = ROOT / "mkosi.extra/usr/lib"


class TpmProbe(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = pathlib.Path(folder.name)
        self.device = self.root / "tpmrm0"
        for bus in ("platform", "acpi"):
            (self.root / bus / "devices").mkdir(parents=True)

    def chip(self, bus="acpi", driver=False):
        chip = self.root / bus / "devices/MSFT0101:00"
        chip.mkdir()
        if driver:
            (chip / "driver").mkdir()

    def asked(self, bus="acpi"):
        file = self.root / bus / "drivers_probe"
        return file.read_text() if file.exists() else None

    def environment(self, seconds=1, answer=2):
        return {
            **os.environ, "APPMAGE_SYS_BUS": str(self.root), "APPMAGE_TPM_DEVICE": str(self.device), "APPMAGE_TPM_PROBE_S": str(seconds), "APPMAGE_TPM_ANSWER_S": str(answer),
            "APPMAGE_TPM_CLASS": str(self.root / "class/tpm0"), "APPMAGE_TPM_MARKS": str(self.root / "marks"),
            "APPMAGE_TPM_TRIED": str(self.root / "tried")}

    def look(self, seconds=1, answer=2):
        began = time.monotonic()
        result = subprocess.run([SCRIPT], capture_output=True, text=True, env=self.environment(seconds, answer))
        self.assertEqual(result.returncode, 0)
        return result.stderr, time.monotonic() - began

    def test_a_chip_without_a_driver_is_asked_again_and_the_end_is_bounded(self):
        self.chip()
        text, took = self.look()
        self.assertEqual(self.asked(), "MSFT0101:00")
        self.assertIsNone(self.asked("platform"))
        self.assertIn("still doesn't answer", text)
        self.assertLess(took, 4)

    def test_it_stops_when_the_chip_answers(self):
        self.chip("platform")
        pcr = self.root / "class/tpm0/pcr-sha384/11"
        pcr.parent.mkdir(parents=True)
        pcr.write_text("0" * 96)
        threading.Timer(0.7, self.device.touch).start()
        text, took = self.look(seconds=30)
        self.assertIn("answers now", text)
        self.assertLess(took, 5)

    def release(self):
        """What systemd runs when the look is over, however it ended."""
        subprocess.run([SCRIPT, "--release"], check=True, capture_output=True, env=self.environment())
        let_go = self.root / "devices/platform/MSFT0101:00/driver/unbind"
        return let_go.read_text() if let_go.exists() else None

    def found(self, value, later=None, look=None, bank="pcr-sha256"):
        """The kernel finds the chip at the first look. As on real computers the acpi device is asked, and the driver
        then sits on the platform one. VALUE: the text of its PCR (None: no answer), LATER: the text a second later."""
        self.chip("acpi")
        real = self.root / "devices/platform/MSFT0101:00"
        pcr = self.root / "class/tpm0" / bank / "11"
        os.mkfifo(self.root / "acpi/drivers_probe")

        def kernel():
            (self.root / "acpi/drivers_probe").read_text()
            (real / "driver").mkdir(parents=True)
            pcr.parent.mkdir(parents=True)
            (self.root / "class/tpm0/device").symlink_to(real)
            os.mkfifo(pcr) if value is None else pcr.write_text(value)
            self.device.touch()
            if later:
                time.sleep(1)
                pcr.with_name("new").write_text(later)
                pcr.with_name("new").replace(pcr)
        # The script goes on when the write is taken; the real write returns when the driver is done.
        thread = threading.Thread(target=kernel)
        thread.start()
        text, took = (look or self.look)(seconds=6)
        thread.join()
        let_go = real / "driver/unbind"
        return text, took, let_go.read_text() if let_go.exists() else None

    def test_a_chip_that_answers_stays(self):
        text, _, let_go = self.found("0" * 64)
        self.assertIsNone(let_go)
        self.assertIn("answers now", text)
        self.assertIsNone(self.release())  # systemd ends the unit when it leaves the initrd: a proven chip stays

    def test_a_chip_that_answers_only_now_and_then_is_put_aside(self):
        """Seen in a test machine: three reads went well, the first measurement didn't, and the computer restarted."""
        def answers():
            while not self.device.exists():
                time.sleep(0.02)
            while True:
                with open(self.root / "class/tpm0/pcr-sha256/11", "w") as file:  # waits for a reader
                    time.sleep(0.6)
                    file.write("0" * 64)
                time.sleep(0.05)  # else the next open meets the reader that is just leaving

        def slowly():
            try:
                answers()
            except OSError:  # nobody waited so long, or the test is over
                if self.device.exists():
                    slowly()

        def moody(seconds):
            threading.Thread(target=slowly, daemon=True).start()
            return self.look(seconds, 3)
        _, _, let_go = self.found(None, look=moody)
        self.assertEqual(let_go, "MSFT0101:00")

    def test_a_chip_with_nothing_to_read_is_put_aside(self):
        _, _, let_go = self.found("0" * 64, bank="other")
        self.assertEqual(let_go, "MSFT0101:00")

    def test_a_look_ended_from_outside_leaves_no_unproven_chip(self):
        def killed(seconds):
            process = subprocess.Popen([SCRIPT], stderr=subprocess.DEVNULL, start_new_session=True, env=self.environment(seconds, 60))
            while not self.device.exists():
                time.sleep(0.05)
            time.sleep(0.3)  # it waits for an answer that never comes
            os.killpg(process.pid, 9)
            process.wait()
            return "", 0
        _, _, let_go = self.found(None, look=killed)
        self.assertIsNone(let_go)
        self.assertEqual(self.release(), "MSFT0101:00")

    def test_a_chip_the_kernel_found_itself_is_never_let_go(self):
        self.chip("platform", driver=True)
        self.device.touch()
        self.look()
        self.assertIsNone(self.release())
        self.assertFalse((self.root / "marks").exists())

    def completed(self):
        """The start got as far as after its last measurement. True when the next start may look again."""
        subprocess.run([SYSTEM / "appmage/appmage-tpm-look-done"], check=True, capture_output=True, env=self.environment())
        return not (self.root / "tried").exists()

    def restarted(self):
        """The next start: the kernel's own look missed the chip again; only the firmware variable is left."""
        self.device.unlink(missing_ok=True)
        for file in (self.root / "marks").iterdir():
            file.unlink()
        (self.root / "acpi/drivers_probe").unlink(missing_ok=True)

    def test_after_a_start_that_failed_with_the_chip_there_is_no_look(self):
        """Good for five answers, dead at the first measurement: one restart, never a second."""
        text, _, _ = self.found("0" * 64)
        self.assertIn("answers now", text)
        self.assertEqual((self.root / "tried").read_bytes(), b"\x07\0\0\x001")
        self.restarted()
        for _ in range(2):  # not in the start after that either
            text, _ = self.look()
            self.assertIsNone(self.asked())
            self.assertIn("not completed", text)
            self.assertFalse(self.completed())  # the drive was opened with the key, and nothing was learnt about the chip

    def test_a_completed_start_allows_the_next_look(self):
        self.found("0" * 64)
        self.assertTrue(self.completed())
        self.setUp()
        self.found("")  # the chip was put aside
        self.device.unlink()
        self.assertFalse(self.completed())  # the driver kept it here, so nothing says it is safe
        self.setUp()
        self.chip()
        self.look()  # no chip came
        self.assertTrue(self.completed())
        self.setUp()
        (self.root / "tried").write_bytes(b"\x07\0\0\x001")
        self.device.touch()  # the kernel's own look found it
        self.assertTrue(self.completed())

    def test_a_look_ended_by_its_time_limit_without_a_chip_allows_the_next_one(self):
        """The driver hangs in the look itself: systemd ends it, no chip ever appears, and --release is all that runs."""
        self.chip()
        process = subprocess.Popen([SCRIPT], stderr=subprocess.DEVNULL, start_new_session=True, env=self.environment(60))
        while not (self.root / "tried").exists() or not self.asked():
            time.sleep(0.05)
        os.killpg(process.pid, 9)
        process.wait()
        self.assertFalse(self.completed())  # not before the look has really ended
        self.assertIsNone(self.release())
        self.assertTrue((self.root / "tried").exists())  # it goes only after the last measurement
        self.assertTrue(self.completed())

    def test_without_a_place_to_remember_it_there_is_no_look(self):
        self.chip()
        environment = self.environment
        self.environment = lambda *a, **k: {**environment(*a, **k), "APPMAGE_TPM_TRIED": str(self.root / "nowhere/tried")}
        text, _ = self.look()
        self.assertIsNone(self.asked())
        self.assertIn("could not be remembered", text)

    def test_the_variable_goes_only_after_the_last_measurement(self):
        unit = (SYSTEM / "systemd/system/appmage-tpm-look-done.service").read_text()
        name = re.search(r"efivars/(\S+)", unit)[1]
        self.assertIn(name + "}", SCRIPT.read_text())
        self.assertIn(name + "}", (SYSTEM / "appmage/appmage-tpm-look-done").read_text())
        self.assertRegex(unit, r"(?m)^Requires=systemd-pcrphase\.service$")
        self.assertRegex(unit, r"(?m)^After=systemd-pcrphase\.service .*systemd-user-sessions\.service")
        self.assertEqual((SYSTEM / "systemd/system" / "multi-user.target.wants/appmage-tpm-look-done.service").readlink().as_posix(), "../appmage-tpm-look-done.service")

    def test_there_is_one_look_in_a_start(self):
        self.chip()
        self.look()
        (self.root / "acpi/drivers_probe").unlink()
        self.look()
        self.assertIsNone(self.asked())

    def test_a_chip_that_wakes_up_a_little_later_stays(self):
        text, _, let_go = self.found("", later="0" * 64)
        self.assertIsNone(let_go)
        self.assertIn("answers now", text)

    def test_a_chip_that_does_not_answer_a_read_is_put_aside(self):
        for value in (None, "", "Timer expired"):
            with self.subTest(value=value):
                self.setUp()
                text, took, let_go = self.found(value)
                self.assertEqual(let_go, "MSFT0101:00")
                self.assertIn("its driver kept it", text)  # nothing took the device away here, and it says so
                self.assertLess(took, 7)

    def test_a_chip_with_a_driver_is_left_alone(self):
        self.chip(driver=True)
        self.look()
        self.assertIsNone(self.asked())

    def test_measuring_waits_for_it_and_it_measures_nothing(self):
        unit = (UNITS / "appmage-initrd-tpm-probe.service").read_text()
        self.assertEqual(re.findall(r"(?m)^(?:Before|Requires|RequiredBy)=.*", unit), ["Before=tpm2.target sysinit.target initrd-root-fs.target"])
        self.assertLessEqual(int(re.search(r"(?m)^TimeoutStartSec=(\d+)$", unit)[1]), 20)
        self.assertLessEqual(int(re.search(r"(?m)^TimeoutStopSec=(\d+)$", unit)[1]), 5)
        self.assertRegex(unit, r"(?m)^ExecStopPost=/usr/lib/appmage/appmage-initrd-tpm-probe --release$")
        self.assertRegex(unit, r"(?m)^RemainAfterExit=yes$")
        self.assertIn("ConditionPathExists=/sys/firmware/acpi/tables/TPM2", unit)
        self.assertIn("ConditionPathExists=!/dev/tpmrm0", unit)
        self.assertTrue((UNITS / "sysinit.target.wants/appmage-initrd-tpm-probe.service").resolve().is_file())
        for path in UNITS.rglob("*"):
            if path.is_file() and not path.is_symlink() and path.name != "appmage-initrd-tpm-probe.service":
                self.assertNotIn("appmage-initrd-tpm-probe", path.read_text(), path)
        for word in ("pcrextend", "cryptsetup", "tpm2_"):
            self.assertNotIn(word, SCRIPT.read_text())


if __name__ == "__main__":
    unittest.main()
