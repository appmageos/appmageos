"""One honest installation percentage (appmage_install_progress.py): never backwards, never past
99 before success, 100 only with success, and it follows what the drive has taken."""
import importlib.util
import json
import pathlib
import re
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location("appmage_install_progress", ROOT / "mkosi.extra/usr/lib/appmage/appmage_install_progress.py")
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)
MIB = MODULE.MIB
# What the window was sent during a real 66 s erase install on a slow drive (test VM, 2026-12-17).
RECORDED = json.loads((ROOT / "tests/fixtures/installer-progress-erase-2026-12-17.json").read_text())


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


def phases():
    return [MODULE.Phase("copy-root", "Writing system image", 6000 * MIB),
            MODULE.Phase("copy-esp", "Writing system image", 150 * MIB),
            MODULE.Phase("setup", "Finishing setup", MODULE.SMALL_WORK),
            MODULE.Phase("boot", "Configuring boot menu", MODULE.SMALL_WORK)]


class InstallProgressTest(unittest.TestCase):
    def setUp(self):
        self.sent, self.clock = [], Clock()
        self.progress = MODULE.InstallProgress(self.sent.append, clock=self.clock)
        self.progress.prepare("Preparing")
        self.progress.plan(phases())

    def percents(self):
        return [entry["percent"] for entry in self.sent]

    def assert_honest(self):
        values = self.percents()
        self.assertEqual(values, sorted(values), "the number went backwards")
        for entry in self.sent:
            self.assertLessEqual(entry["percent"], 100)
            self.assertEqual(entry["percent"] == 100, bool(entry["complete"] and entry["success"]), "100 is said only with success")

    def replay(self):
        """The recorded copies, each partition restarting at 0 as dd does."""
        copies, last = [[]], None
        for entry in RECORDED:
            if entry["label"] != "Writing system image" or entry["percent"] is None:
                continue
            if last is not None and entry["percent"] < last:
                copies.append([])
            copies[-1].append(entry["percent"] / 100)
            last = entry["percent"]
        self.assertGreater(len(copies), 1, "the recording has a restart in it")
        for key, fractions in zip(("copy-root", "copy-esp"), copies):
            self.progress.start(key, MODULE.WRITING)
            for fraction in fractions:
                self.progress.update(fraction)
            self.progress.done()
        self.progress.start("setup")
        self.progress.start("boot")
        self.progress.done()
        self.progress.finish({"success": True})

    def test_the_recording_is_the_bug(self):
        """What the window used to show (each step an equal share, its own percent inside it)."""
        old = [round(100 / e["stepTotal"] * (e["stepIndex"] + (e["percent"] or 0) / 100)) for e in RECORDED if e["stepTotal"]]
        self.assertNotEqual(old, sorted(old), "it went backwards")
        self.assertGreater(max(old), 100, "and past 100")

    def test_the_recorded_install_never_goes_backwards_and_ends_at_100(self):
        self.replay()
        self.assert_honest()
        self.assertEqual(self.percents()[-1], 100)

    def test_the_bar_moves_where_the_work_is(self):
        self.progress.start("copy-root", MODULE.WRITING)
        before = self.progress.percent
        self.progress.done()
        self.assertLessEqual(before, 2)
        self.assertGreaterEqual(self.progress.percent, 90)

    def test_everything_measured_but_not_finished_is_at_most_99(self):
        self.progress.start("boot")
        self.progress.done()
        self.assertEqual(self.progress.percent, 99)

    def test_an_earlier_phase_or_a_smaller_fraction_changes_nothing(self):
        self.progress.start("copy-root")
        self.progress.update(0.5)
        half = self.progress.percent
        self.progress.update(0.2)
        self.progress.start("prepare")
        self.assertEqual(self.progress.percent, half)
        self.assertEqual(self.sent[-1]["label"], "Writing system image")

    def test_no_step_or_number_is_claimed_before_the_work_is_known(self):
        self.assertEqual((self.sent[0]["label"], self.sent[0]["stepTotal"], self.sent[0]["percent"]), ("Preparing", 0, 0))

    def test_steps_group_phases_with_one_label(self):
        self.progress.start("copy-esp")
        self.assertEqual((self.sent[-1]["stepIndex"], self.sent[-1]["stepTotal"]), (1, 4))
        self.progress.start("boot")
        self.assertEqual(self.sent[-1]["stepIndex"], 3)

    def test_standing_still_is_counted_and_never_hidden(self):
        self.progress.start("copy-root", MODULE.WRITING)
        self.progress.update(0.4)
        self.clock.now += 20
        self.progress.update(0.4, MODULE.FLUSHING)   # polled again, nothing moved
        answer = MODULE.with_idle_seconds(self.sent[-1], clock=self.clock)
        self.assertEqual((answer["idleSeconds"], answer["activity"]), (20, "flushing"))
        self.assertNotIn("movedAt", answer)
        self.progress.update(0.5)
        self.assertEqual(MODULE.with_idle_seconds(self.sent[-1], clock=self.clock)["idleSeconds"], 0)

    def test_the_meter_counts_what_the_drive_took(self):
        with tempfile.TemporaryDirectory() as folder:
            stats = pathlib.Path(folder) / "diskstats"

            def write(sectors):
                stats.write_text(f" 253 0 vda 1 0 8 0 9 0 999999 0 0 0 0\n 253 2 vda2 1 0 8 0 9 0 {sectors} 0 0 0 0\n")

            write(1000)
            meter = MODULE.WriteMeter("vda2", 100 * 512, read=lambda name: MODULE.sectors_written(name, stats))
            self.assertEqual(meter.fraction(), 0)
            write(1050)
            self.assertEqual(meter.fraction(), 0.5)
            write(5000)
            self.assertEqual(meter.fraction(), 1.0)
            self.assertIsNone(MODULE.WriteMeter("nope", 10, read=lambda name: MODULE.sectors_written(name, stats)).fraction())



class DeployedTogetherTest(unittest.TestCase):
    """installerd imports its helpers at start. One missing from a deploy list left the service
    restarting forever after a `just sync` onto an older image (test VM, 2026-12-17)."""

    def test_every_helper_installerd_imports_is_in_both_deploy_lists(self):
        source = (ROOT / "mkosi.extra/usr/lib/appmage/appmage-installerd.py").read_text()
        helpers = set(re.findall(r"^(?:import|from) (appmage_(?!dbus_server)\w+)", source, re.M))
        self.assertIn("appmage_install_progress", helpers)
        for names in re.findall(r"^from appmage_dbus_server import ([\w, ]+)", source, re.M):
            helpers |= {f"appmage_dbus_server/{name.strip()}" for name in names.split(",")}
        self.assertIn("appmage_dbus_server/polkit", helpers)
        for script in ("scripts/sync-all.sh", "scripts/lib/installer-e2e.sh"):
            text = (ROOT / script).read_text()
            self.assertEqual([name for name in sorted(helpers) if f"/usr/lib/appmage/{name}.py" not in text], [], script)


if __name__ == "__main__":
    unittest.main()
