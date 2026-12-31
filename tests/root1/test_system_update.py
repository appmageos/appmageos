import json
import os
import pathlib
import sys
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
import types as _types

class _FakeDBusException(Exception):
    def __init__(self, message="", name=None):
        super().__init__(message); self.name = name

sys.modules.setdefault("dbus", _types.SimpleNamespace(
    DBusException=_FakeDBusException,
    exceptions=_types.SimpleNamespace(DBusException=_FakeDBusException),
))

from appmage_dbus_server import signed_artifacts as sa, system_update as su  # noqa: E402


# What every signed document carries (signed_artifacts.FIELDS).
SIGNED = {"product": "AppMageOS", "profile": "release", "architecture": os.uname().machine,
          "channel": "stable", "issuedAt": "2026-12-01T00:00:00Z"}


class FakeService:
    def __init__(self):
        self.signals = []
        self.download_manager = mock.Mock()
        self.log = mock.Mock()

    def require(self, *a, **k):
        pass


    def sender_uid(self, sender):
        return 0

    def run_command(self, *a, **k):
        return ""

    def SystemUpdateStatusChanged(self, p): self.signals.append(("status", p))
    def SystemUpdateReady(self, p): self.signals.append(("ready", p))
    def SystemUpdateFailed(self, p): self.signals.append(("failed", p))
    def SystemUpdateReverted(self, p): self.signals.append(("reverted", p))


class SystemUpdateTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = pathlib.Path(self.tmp.name)
        self._patch = mock.patch.multiple(
            su,
            STATE_DIR=base / "state",
            TXN_FILE=base / "state/transaction.json",
            PREFS_FILE=base / "state/preferences.json",
            HISTORY_FILE=base / "state/history.jsonl",
            ANTIREPLAY_FILE=base / "state/anti-replay.json",
            STAGING=base / "staging",
        )
        self._patch.start()
        (base / "state").mkdir(parents=True)
        (base / "staging").mkdir(parents=True)
        # A successful boot refreshes the ESP's Secure Boot files: never the ESP of
        # the machine running these tests (covered in test_secureboot_keys_refresh).
        refresh = mock.patch("appmage_secureboot_keys.refresh_running_system",
                             return_value={"removedAuto": [], "errors": []})
        self.refresh_keys = refresh.start()
        self.addCleanup(refresh.stop)
        # Nor its boot variables (test_the_new_release_becomes_the_normal_start uses its own folder).
        keep = mock.patch("appmage_disk_protection.remember_started_entry")
        self.keep_entry = keep.start()
        self.addCleanup(keep.stop)
        self.svc = FakeService()
        self.eng = su.SystemUpdateOperations(self.svc)

    def tearDown(self):
        self._patch.stop()
        self.tmp.cleanup()

    def test_roothash_halves_format_as_partuuids(self):
        rh = "d37fe073574ac25233e71bea625052aec9f48161fce504fa921ea4987c152acf"
        a, b = su._halves(rh)
        self.assertEqual(a, "d37fe073-574a-c252-33e7-1bea625052ae")
        self.assertEqual(b, "c9f48161-fce5-04fa-921e-a4987c152acf")

    def test_check_refuses_on_a_non_release_system(self):
        with mock.patch.object(self.eng, "_is_release_installed", return_value=False):
            out = json.loads(self.eng.check_for_update(None))
        self.assertEqual(out["state"], "IDLE")
        self.assertIn("reason", out)

    def test_anti_replay_rejects_a_lower_release_sequence(self):
        su._atomic_write(su.ANTIREPLAY_FILE, json.dumps({"highestTrustedRelease": 50}))

        def fake_download(url, dest, timeout=120):
            pathlib.Path(dest).write_text(json.dumps(
                {"releaseSequence": 40, "version": "0.1.9", "manifest": "releases/0.1.9/manifest.json"}))

        with mock.patch.object(self.eng, "_is_release_installed", return_value=True), \
             mock.patch.object(su, "_download", side_effect=fake_download), \
             mock.patch.object(sa, "check_signature"):
            out = json.loads(self.eng.check_for_update(None))
        self.assertEqual(out["state"], "IDLE")
        self.assertIn("newer release was already seen", out.get("message", ""))

    def test_transaction_state_persists_and_signals(self):
        self.eng._set_txn(state="CHECKING")
        self.assertEqual(self.eng._txn()["state"], "CHECKING")
        self.assertTrue(any(k == "status" for k, _ in self.svc.signals))

    def test_an_update_whose_download_ended_does_not_wait_for_ever(self):
        """The download is a task: it can be cancelled as one, and a shutdown cancels it too."""
        from appmage_dbus_server import jobs
        store = jobs.JobStore(pathlib.Path(self.tmp.name) / "jobs")
        job = store.create(kind="download.desync-blob", owner_uid=0, title="t", message="m")["jobId"]
        store.update(job, state="cancelled")
        whole = store.path_for(job).read_text()

        def after_a_tick():
            self.eng._set_txn(state="TRANSFERRING_ROOT", rootJobId=job, targetVersion="0.4.0")
            with mock.patch.object(jobs, "JobStore", lambda: store):
                self.assertTrue(self.eng.pump())
            return self.eng._txn()["state"]
        self.assertEqual("CANCELLED", after_a_tick())
        store.path_for(job).write_text("[]")
        self.assertEqual("FAILED", after_a_tick())
        store.path_for(job).unlink()
        self.assertEqual("FAILED", after_a_tick())
        store.path_for(job).write_text(whole)
        with mock.patch.object(store, "get", side_effect=OSError(5, "Input/output error")):
            self.assertEqual("TRANSFERRING_ROOT", after_a_tick())

    def test_mark_boot_result_detects_rollback(self):
        self.eng._set_txn(state="TRIAL_BOOT", targetVersion="0.2.1", releaseSequence=21)
        with mock.patch.object(self.eng, "_running_version", return_value="0.2.0"):
            self.eng.mark_boot_result(None)
        self.assertEqual(self.eng._txn()["state"], "REVERTED")
        self.assertTrue(any(k == "reverted" for k, _ in self.svc.signals))

    def test_a_preview_is_never_recorded_as_taken_back(self):
        self.eng._set_txn(state="READY_TO_RESTART", targetVersion="0.2.1", releaseSequence=21, preview=True)
        with mock.patch.object(self.eng, "_running_version", return_value="0.2.0"):
            self.eng.mark_boot_result(None)
        self.assertEqual(self.eng._txn()["state"], "READY_TO_RESTART")

    def test_mark_boot_result_records_success(self):
        self.eng._set_txn(state="TRIAL_BOOT", targetVersion="0.2.1", releaseSequence=21)
        with mock.patch.object(self.eng, "_running_version", return_value="0.2.1"):
            self.eng.mark_boot_result(None)
        self.assertEqual(self.eng._txn()["state"], "SUCCESS")
        self.refresh_keys.assert_called_once_with()
        self.keep_entry.assert_called_once_with("appmageos_0.2.1.efi")

    def test_a_start_that_is_not_an_update_leaves_the_boot_choice_alone(self):
        for state, running in (("TRIAL_BOOT", "0.2.0"), ("SUCCESS", "0.2.1"), ("IDLE", "0.2.1")):
            self.eng._set_txn(state=state, targetVersion="0.2.1", releaseSequence=21)
            with mock.patch.object(self.eng, "_running_version", return_value=running):
                self.eng.mark_boot_result(None)
        self.keep_entry.assert_not_called()

    def test_a_boot_choice_that_cannot_be_written_is_logged_and_the_update_still_counts(self):
        self.keep_entry.side_effect = OSError("read-only")
        self.eng._set_txn(state="TRIAL_BOOT", targetVersion="0.2.1", releaseSequence=21)
        with mock.patch.object(self.eng, "_running_version", return_value="0.2.1"):
            self.eng.mark_boot_result(None)
        self.assertEqual(self.eng._txn()["state"], "SUCCESS")
        self.assertEqual("system_update.keep_new_release", self.svc.log.event.call_args_list[0].args[1])

    def test_a_preference_of_a_wrong_kind_is_refused_and_a_stored_one_counts_as_never_set(self):
        defaults = json.loads(self.eng.get_preferences(None))["preferences"]
        for bad in ("[]", "null", "no json", '{"checkAutomatically":"no"}', '{"onlyWhenIdle":1}', '{"maintenanceWindow":"02:00"}',
                    '{"maintenanceWindow":{"start":"25:00","end":"05:00"}}', '{"maintenanceWindow":{"start":"02:00"}}'):
            with self.subTest(bad):
                with self.assertRaises(su.dbus.exceptions.DBusException) as refused:
                    self.eng.set_preferences(bad, None)
                self.assertIn("Invalid update preferences", str(refused.exception))
                self.assertEqual(json.loads(self.eng.get_preferences(None))["preferences"], defaults)
        for stored in ("[]", '"text"', '{"maintenanceWindow":3,"checkAutomatically":"no"}'):
            su.PREFS_FILE.parent.mkdir(parents=True, exist_ok=True)
            su.PREFS_FILE.write_text(stored)
            self.assertEqual(json.loads(self.eng.get_preferences(None))["preferences"], defaults, stored)
        window = {"start": "01:30", "end": "04:00"}
        self.assertEqual(json.loads(self.eng.set_preferences(json.dumps({"maintenanceWindow": window}), None))["preferences"]["maintenanceWindow"], window)

    def test_preferences_roundtrip_defaults_preserved(self):
        self.eng.set_preferences(json.dumps({"downloadAutomatically": True}), None)
        prefs = json.loads(self.eng.get_preferences(None))["preferences"]
        self.assertTrue(prefs["downloadAutomatically"])
        self.assertFalse(prefs["restartAutomatically"])  # default kept
        self.assertTrue(prefs["checkAutomatically"])

    def test_apply_refuses_when_nothing_is_ready(self):
        self.eng._set_txn(state="AVAILABLE")
        with self.assertRaises(Exception):
            self.eng.apply_pending_update(None)


class DevImagePreviewTests(SystemUpdateTests):
    """A development image never installs an update; the opt-in preview runs
    the real check, transfer and verification and stops at READY_TO_RESTART."""

    MANIFEST = {
        **SIGNED, "kind": "os-manifest", "uki": {"artifact": "AppMageOS_0.2.1.efi"},
        "version": "0.2.1", "releaseSequence": 21,
        "roothash": "afa4de5c157445a7113424ba58f27bfe91ec8388c4a9e50977bf97428dae66af",
        "root": {"indexSha256": "ab" * 32, "payloadSize": 1000, "expectedPartUuid": "afa4de5c-1574-45a7-1134-24ba58f27bfe"},
        "verity": {"size": 10, "sha256": "cd" * 32, "expectedPartUuid": "91ec8388-c4a9-e509-77bf-97428dae66af"},
        "requirements": {},
    }

    def setUp(self):
        super().setUp()
        base = pathlib.Path(self.tmp.name)
        self._dev = mock.patch.multiple(su, DEV_MODE_MARKER=base / "development-mode",
                                        INSTALLED_MARKER=base / "installed.json",
                                        PREVIEW_DIR=base / "state/preview")
        self._dev.start()
        (base / "development-mode").write_text("")
        (base / "installed.json").write_text("{}")
        self.svc.download_manager._create.return_value = json.dumps({"jobId": "job-1"})
        self.svc.run_command = mock.Mock(return_value="")

    def tearDown(self):
        self._dev.stop()
        super().tearDown()

    def _discover(self):
        channel = {**SIGNED, "kind": "os-channel", "version": "0.2.1", "expiresAt": "2999-01-01T00:00:00Z",
                   "releaseSequence": 21, "manifest": "releases/0.2.1/manifest.json"}
        man_text = json.dumps(self.MANIFEST)
        import hashlib
        channel["manifestSha256"] = hashlib.sha256(man_text.encode()).hexdigest()

        def fake_download(url, dest, timeout=120):
            if url.endswith("stable.json"):
                pathlib.Path(dest).write_text(json.dumps(channel))
            elif url.endswith("manifest.json"):
                pathlib.Path(dest).write_text(man_text)
            else:
                pathlib.Path(dest).write_text("sig")
        return fake_download

    def _check(self):
        with mock.patch.object(su, "_download", side_effect=self._discover()), \
             mock.patch.object(sa, "check_signature") as verify, \
             mock.patch.object(su, "_portal_base", return_value="http://portal.test"), \
             mock.patch.object(self.eng, "_running_version", return_value="0.2.0"), \
             mock.patch.object(self.eng, "_estimate_download", return_value=1234):
            out = json.loads(self.eng.check_for_update(None))
        return out, verify

    # A check always ends, with a code the session words, never raw text.
    def _failing_check(self, error):
        self.eng.set_preferences(json.dumps({"devImagePreview": True}), None)
        with mock.patch.object(su, "_download", side_effect=error), \
             mock.patch.object(su, "_portal_base", return_value="http://portal.test"):
            with self.assertRaises(su.dbus.exceptions.DBusException) as raised:
                self.eng.check_for_update(None)
        return str(raised.exception), json.loads(self.eng.update_status(None))

    def test_a_failed_check_ends_idle_with_a_code_not_raw_text(self):
        import subprocess
        offline = subprocess.CalledProcessError(6, ["curl", "-fL", "http://portal.test/artifacts/x"])
        message, status = self._failing_check(offline)
        # The real dbus library puts the error name in front; appmage-rootctl drops it.
        self.assertRegex(message, r"^(org\.appmage\.Root1\.Error\.\w+: )?update-check:unreachable$")
        self.assertEqual(status["state"], "IDLE")
        self.assertEqual(status["lastCheckError"], "unreachable")
        self.assertNotIn("curl", json.dumps(status))
        message, status = self._failing_check(sa.SignedArtifactError("update signature is not valid"))
        self.assertEqual(status["lastCheckError"], "verify")
        message, status = self._failing_check(OSError("disk on fire"))
        self.assertEqual(status["lastCheckError"], "failed")

    def test_a_successful_check_clears_the_last_check_error(self):
        self.eng._set_txn(state="IDLE", lastCheckError="unreachable")
        self.eng.set_preferences(json.dumps({"devImagePreview": True}), None)
        out, _ = self._check()
        self.assertIsNone(out.get("lastCheckError"))

    def test_a_check_that_never_ended_is_reported_ended(self):
        self.eng._set_txn(state="CHECKING", startedAt=su._now() - su.CHECK_DEADLINE_MS - 1000)
        status = json.loads(self.eng.update_status(None))
        self.assertEqual(status["state"], "IDLE")
        self.assertEqual(status["lastCheckError"], "unreachable")
        self.eng._set_txn(state="CHECKING", startedAt=su._now())
        self.assertEqual(json.loads(self.eng.update_status(None))["state"], "CHECKING", "a check in time is left alone")

    def test_an_update_whose_download_never_began_is_ended(self):
        self.eng._set_txn(state="PREPARING", startedAt=su._now())
        self.eng.pump()
        self.assertEqual(self.eng.state(), "PREPARING", "one that has just begun is left alone")
        self.eng._set_txn(startedAt=su._now() - su.PREPARE_DEADLINE_MS - 1000)
        self.eng.pump()
        self.assertEqual(self.eng.state(), "FAILED")

    def test_downloads_have_a_connect_deadline(self):
        with mock.patch.object(su.subprocess, "run") as run:
            su._download("http://portal.test/x", "/tmp/x", timeout=30)
        self.assertIn("--connect-timeout", run.call_args.args[0])

    def test_dev_image_without_preview_explains_and_checks_nothing(self):
        with mock.patch.object(su, "_download") as download:
            out = json.loads(self.eng.check_for_update(None))
        download.assert_not_called()
        self.assertEqual(out["state"], "IDLE")
        self.assertEqual(out["reason"], "development-image")
        self.assertIn("preview", out["message"])

    def test_status_reports_development_mode(self):
        out = json.loads(self.eng.update_status(None))
        self.assertEqual(out["mode"], "development")
        self.assertTrue(out["previewAvailable"])
        self.assertFalse(out["previewEnabled"])

    def test_preview_runs_the_real_signed_discovery(self):
        self.eng.set_preferences(json.dumps({"devImagePreview": True}), None)
        out, verify = self._check()
        self.assertEqual(out["state"], "AVAILABLE")
        self.assertTrue(out["preview"])
        self.assertEqual(out["targetVersion"], "0.2.1")
        self.assertIn("never installs", out["message"])
        self.assertEqual(verify.call_count, 2)  # channel and manifest signatures

    def test_start_on_dev_image_without_preview_is_refused(self):
        self.eng._set_txn(state="AVAILABLE", manifest=self.MANIFEST)
        with mock.patch.object(su, "_portal_base", return_value="http://portal.test"):
            with self.assertRaises(Exception) as caught:
                self.eng.start_update(None)
        self.assertIn("never installs", str(caught.exception))
        self.svc.download_manager._create.assert_not_called()

    def test_preview_transfer_targets_a_staging_file_never_a_slot(self):
        self.eng.set_preferences(json.dumps({"devImagePreview": True}), None)
        self._check()
        with mock.patch.object(su, "_portal_base", return_value="http://portal.test"), \
             mock.patch.object(self.eng, "_active_pair", side_effect=AssertionError("no slots on dev")), \
             mock.patch.object(self.eng, "_inactive_pair", side_effect=AssertionError("no slots on dev")), \
             mock.patch.object(su.shutil, "disk_usage", return_value=mock.Mock(free=10 ** 12)):
            out = json.loads(self.eng.start_update(None))
        self.assertTrue(out["preview"])
        spec = self.svc.download_manager._create.call_args.args[0]
        self.assertEqual(spec["provider"], "desync-blob")
        self.assertTrue(spec["artifact"].startswith("preview/"))
        # A file inside the preview folder, never a partition, and its own chunk cache beside it.
        target = pathlib.Path(spec["targetDevicePath"])
        self.assertEqual(target.name, "root.img")
        self.assertEqual(target.parent.parent, su.PREVIEW_DIR)
        self.assertEqual(pathlib.Path(spec["chunkCacheDir"]).parent, target.parent)
        self.assertEqual(self.eng._txn()["previewRootPath"], str(target))
        self.assertNotIn("seedDevice", spec)
        self.assertEqual(spec["caibxSha256"], "ab" * 32)
        self.assertEqual(self.eng._txn()["state"], "TRANSFERRING_ROOT")

    def test_a_new_preview_removes_what_a_failed_one_left(self):
        stale = su.PREVIEW_DIR / "1-0.2.1-preview" / "root.img"
        stale.parent.mkdir(parents=True)
        stale.write_bytes(b"x" * 10)
        self.eng.set_preferences(json.dumps({"devImagePreview": True}), None)
        self._check()
        with mock.patch.object(su, "_portal_base", return_value="http://portal.test"), \
             mock.patch.object(su.shutil, "disk_usage", return_value=mock.Mock(free=10 ** 12)):
            json.loads(self.eng.start_update(None))
        self.assertFalse(stale.parent.exists())

    def test_a_new_attempt_drops_the_last_failure(self):
        # Status kept saying the previous attempt's error while the new one ran (test laptop, 2026-12-09).
        self.eng._set_txn(state="FAILED", failureMessage="The update download failed: EROFS")
        self.eng.set_preferences(json.dumps({"devImagePreview": True}), None)
        out, _ = self._check()
        self.assertNotIn("EROFS", json.dumps(out))
        with mock.patch.object(su, "_portal_base", return_value="http://portal.test"), \
             mock.patch.object(su.shutil, "disk_usage", return_value=mock.Mock(free=10 ** 12)):
            self.eng.start_update(None)
        self.assertFalse(self.eng._txn().get("failureMessage"))

    def test_preview_space_counts_the_image_and_its_chunks(self):
        # The root (1000), its chunks (up to 1000 more), verity (10) and the headroom.
        self.eng.set_preferences(json.dumps({"devImagePreview": True}), None)
        self._check()
        enough_for_the_image_only = 1000 + 10 + su.PREVIEW_HEADROOM_BYTES
        with mock.patch.object(su, "_portal_base", return_value="http://portal.test"), \
             mock.patch.object(su.shutil, "disk_usage", return_value=mock.Mock(free=enough_for_the_image_only)):
            out = json.loads(self.eng.start_update(None))
        self.assertFalse(out["ok"])

    def test_preview_needs_free_space(self):
        self.eng.set_preferences(json.dumps({"devImagePreview": True}), None)
        self._check()
        with mock.patch.object(su, "_portal_base", return_value="http://portal.test"), \
             mock.patch.object(su.shutil, "disk_usage", return_value=mock.Mock(free=10)):
            out = json.loads(self.eng.start_update(None))
        self.assertFalse(out["ok"])
        self.assertEqual(self.eng._txn()["state"], "FAILED")

    def test_finished_preview_transfer_starts_preview_verify_not_finalize(self):
        self.eng._set_txn(state="TRANSFERRING_ROOT", preview=True, rootJobId="job-1", transactionId="1-0.2.1-preview")
        store = mock.Mock()
        store.get.return_value = {"state": "succeeded"}
        with mock.patch.dict(sys.modules, {"appmage_dbus_server.jobs": _types.SimpleNamespace(JobStore=lambda: store)}):
            self.eng.pump()
        cmd = self.svc.run_command.call_args.args[0]
        self.assertEqual(cmd[0], "systemd-run")
        self.assertIn("--preview", cmd)
        self.assertFalse(any("appmage-os-update-finalize@" in c for c in cmd))
        self.assertEqual(self.eng._txn()["state"], "VERIFYING")

    def finalizing(self, unit, running="0.2.0", **txn):
        self.eng._set_txn(**{"state": "VERIFYING", "transactionId": "1-0.2.1", "targetVersion": "0.2.1", "failureCode": None, **txn})
        self.svc.run_command = mock.Mock(side_effect=unit if callable(unit) else lambda args, **_kw: unit if args[1] == "show" else "")
        boot = pathlib.Path(self.tmp.name) / "boot"
        boot.mkdir(exist_ok=True)
        (boot / "appmageos_0.2.1+3-0.efi").touch()
        with mock.patch.object(self.eng, "_boot_dir", return_value=(boot, "x")), \
             mock.patch.object(self.eng, "_running_version", return_value=running):
            self.eng.pump()
        return self.eng._txn()["state"], sorted(path.name for path in boot.iterdir())

    def test_a_verification_that_ended_without_a_result_fails_and_leaves_nothing_bootable(self):
        for state in ("VERIFYING", "TRANSFERRING_VERITY"):
            self.assertEqual(self.finalizing("ActiveState=inactive\nJob=0", state=state), ("FAILED", []))
        self.assertEqual(self.finalizing("ActiveState=failed\nJob=0"), ("FAILED", []))

    def test_a_result_that_arrives_while_the_worker_ends_counts(self):
        for change in ({"state": "READY_TO_RESTART"}, {"transactionId": "2-0.2.1"}):
            def show(args, change=change, **_kw):
                if args[1] == "show":
                    self.eng._set_txn(**change)
                    return "ActiveState=inactive\nJob=0"
                return ""
            self.assertEqual(self.finalizing(show), (change.get("state", "VERIFYING"), ["appmageos_0.2.1+3-0.efi"]))

    def test_a_verification_that_runs_or_waits_for_its_start_goes_on(self):
        for unit in ("ActiveState=activating\nJob=7", "ActiveState=inactive\nJob=7", ""):
            self.assertEqual(self.finalizing(unit), ("VERIFYING", ["appmageos_0.2.1+3-0.efi"]))

    def test_an_update_that_was_committed_before_a_power_cut_counts_as_installed_once_it_runs(self):
        self.assertEqual(self.finalizing("ActiveState=inactive\nJob=0", running="0.2.1")[0], "VERIFYING")
        with mock.patch.object(self.eng, "_running_version", return_value="0.2.1"):
            self.eng.mark_boot_result(None)
        self.assertEqual(self.eng._txn()["state"], "SUCCESS")

    def test_verified_preview_stops_at_ready_and_arms_nothing(self):
        self.eng._set_txn(state="VERIFYING", preview=True, targetVersion="0.2.1", releaseSequence=21)
        self.eng.finalize_result(json.dumps({"ok": True}), None)
        txn = self.eng._txn()
        self.assertEqual(txn["state"], "READY_TO_RESTART")
        self.assertIn("restart to apply", txn["message"])
        self.svc.run_command.assert_not_called()  # no bootctl set-oneshot
        self.assertFalse(su.ANTIREPLAY_FILE.exists())
        self.assertFalse(any(k == "ready" for k, _ in self.svc.signals))

    def test_a_preview_is_never_applied(self):
        self.eng._set_txn(state="READY_TO_RESTART", preview=True, targetVersion="0.2.1")
        with self.assertRaises(Exception):
            self.eng.apply_pending_update(None)
        self.svc.run_command.assert_not_called()  # no reboot

    def test_turning_preview_off_discards_it(self):
        self.eng._set_txn(state="READY_TO_RESTART", preview=True, targetVersion="0.2.1")
        self.eng.set_preferences(json.dumps({"devImagePreview": False}), None)
        self.assertEqual(self.eng._txn()["state"], "IDLE")


class PreviewLocationTests(unittest.TestCase):
    """/var/cache was a 1.5 GB tmpfs on every install mode until 0.3 (still in the live session):
    a multi-GB preview image there fails at once (test laptop, 2026-12-09)."""

    def test_preview_lives_on_disk_beside_the_transaction(self):
        self.assertEqual(su.PREVIEW_DIR, su.STATE_DIR / "preview")
        self.assertFalse(str(su.PREVIEW_DIR).startswith("/var/cache"))

    def test_the_download_worker_may_write_there(self):
        # ProtectSystem=strict: without this the transfer failed with EROFS (test laptop, 2026-12-09).
        unit = (ROOT / "mkosi.extra/usr/lib/systemd/system/appmage-download-worker@.service").read_text()
        rw = next(l for l in unit.splitlines() if l.startswith("ReadWritePaths="))
        self.assertIn(f"-{su.PREVIEW_DIR}", rw.split("=", 1)[1].split())

    def test_finalize_verifies_the_same_folder(self):
        text = (ROOT / "mkosi.extra/usr/lib/appmage/appmage-os-update-finalize").read_text()
        self.assertIn(f'pathlib.Path("{su.PREVIEW_DIR}")', text)


class StagedUpdateTests(SystemUpdateTests):
    def test_a_check_never_resets_a_staged_update(self):
        self.eng._set_txn(state="READY_TO_RESTART", targetVersion="0.2.1")
        with mock.patch.object(self.eng, "_is_release_installed", return_value=True), \
             mock.patch.object(su, "_download") as download:
            out = json.loads(self.eng.check_for_update(None))
        download.assert_not_called()
        self.assertEqual(out["state"], "READY_TO_RESTART")


class SlotSizesAcceptedTests(unittest.TestCase):
    """Every install layout in the field takes an update: 0.2 installs (B 6 GiB,
    64 MiB verity), 0.3 pre-release installs (12 GiB, 256 MiB) and installs from
    the 10 GiB / 128 MiB constant (image-size-and-partition-layout.md §5). The
    only rule is payload <= slot."""

    MANIFEST = {"version": "0.3.0", "releaseSequence": 30, "root": {"payloadSize": 3_436_441_600, "index": "root.caibx",
                                               "indexSha256": "ab" * 32, "expectedPartUuid": "a"},
                "verity": {"size": 27_070_464, "artifact": "root.verity", "expectedPartUuid": "b"},
                "roothash": "00" * 32}

    setUp = SystemUpdateTests.setUp
    tearDown = SystemUpdateTests.tearDown
    free = 10 ** 12

    def _start(self, root_bytes, verity_bytes):
        su.TXN_FILE.write_text(json.dumps({"state": "AVAILABLE", "manifest": self.MANIFEST}))
        self.svc.download_manager._create.return_value = json.dumps({"jobId": "job-1"})
        active = {"root": "/dev/sda2", "verity": "/dev/sda3", "roothash": "00" * 32}
        inactive = {"root": "/dev/sda4", "verity": "/dev/sda5", "rootBytes": root_bytes, "verityBytes": verity_bytes}
        with mock.patch.object(self.eng, "_is_dev_image", return_value=False), \
             mock.patch.object(su, "_portal_base", return_value="http://portal.test"), \
             mock.patch.object(self.eng, "_active_pair", return_value=active), \
             mock.patch.object(self.eng, "_inactive_pair", return_value=inactive), \
             mock.patch.object(self.eng, "_prune_stale_ukis_for"), \
             mock.patch.object(self.eng, "_running_version", return_value="0.2.0"), \
             mock.patch.object(su.shutil, "disk_usage", return_value=mock.Mock(free=self.free)):
            self.eng.start_update(None)
        return self.eng._txn()

    def test_every_field_layout_is_accepted(self):
        GIB, MIB = 1024 ** 3, 1024 ** 2
        for root_bytes, verity_bytes in ((6 * GIB, 64 * MIB), (12 * GIB, 256 * MIB), (10 * GIB, 128 * MIB)):
            with self.subTest(root=root_bytes, verity=verity_bytes):
                txn = self._start(root_bytes, verity_bytes)
                self.assertEqual(txn.get("state"), "TRANSFERRING_ROOT", txn.get("failureMessage"))

    def test_a_slot_smaller_than_the_payload_is_refused(self):
        txn = self._start(3 * 1024 ** 3, 128 * 1024 ** 2)
        self.assertEqual(txn.get("state"), "FAILED")
        self.assertIn("too small", txn.get("failureMessage") or "")


GIB, MIB = 1024 ** 3, 1024 ** 2
R, V = su.ROOT_PARTTYPE, su.ROOT_VERITY_PARTTYPE


def _part(path, ptype, label, size, disk="/dev/sda"):
    return {"path": path, "parttype": ptype, "partlabel": label, "partuuid": path[-1] * 8,
            "type": "part", "disk": disk, "_size": size}


def _portable(active_label="AppMageOS_0.3.0", b_label="_empty", c_label="_empty"):
    """A 0.3 portable USB after setup: flashed A/A-verity, var, then the 10 GiB
    slots B and C with their verity slots; plus an internal disk with its own
    root slots that must never be chosen."""
    return [
        _part("/dev/sda1", "c12a7328-f81f-11d2-ba4b-00a0c93ec93b", "esp", GIB),
        _part("/dev/sda2", R, active_label, 3_436_441_600),
        _part("/dev/sda3", V, active_label + "_verity", 27 * MIB),
        _part("/dev/sda4", "4d21b016-b534-45c2-a9fb-5c16e091fd2d", "var", 30 * GIB),
        _part("/dev/sda5", R, b_label, 10 * GIB),
        _part("/dev/sda6", V, b_label, 128 * MIB),
        _part("/dev/sda7", R, c_label, 10 * GIB),
        _part("/dev/sda8", V, c_label, 128 * MIB),
        _part("/dev/nvme0n1p2", R, "_empty", 12 * GIB, disk="/dev/nvme0n1"),
        _part("/dev/nvme0n1p3", V, "_empty", 256 * MIB, disk="/dev/nvme0n1"),
    ]


class TargetSlotTests(unittest.TestCase):
    """Updates alternate between the two largest slots (image-size-and-partition-layout.md §5.2)."""

    setUp = SystemUpdateTests.setUp
    tearDown = SystemUpdateTests.tearDown

    def _target(self, parts, active_root, active_verity):
        sizes = {p["path"]: p["_size"] for p in parts}
        with mock.patch.object(su, "_lsblk_parts", return_value=parts), \
             mock.patch.object(su, "_blk_bytes", side_effect=lambda path: sizes[path]), \
             mock.patch.object(self.eng, "_active_pair",
                               return_value={"root": active_root, "verity": active_verity, "roothash": "00" * 32}):
            return self.eng._inactive_pair()

    def test_portable_usb_moves_from_the_flashed_slot_to_b_then_alternates_b_and_c(self):
        first = self._target(_portable(), "/dev/sda2", "/dev/sda3")
        self.assertEqual((first["root"], first["verity"], first["rootBytes"]), ("/dev/sda5", "/dev/sda6", 10 * GIB))
        second = self._target(_portable(b_label="AppMageOS_0.3.1"), "/dev/sda5", "/dev/sda6")
        self.assertEqual((second["root"], second["verity"]), ("/dev/sda7", "/dev/sda8"))
        third = self._target(_portable(b_label="AppMageOS_0.3.1", c_label="AppMageOS_0.3.2"), "/dev/sda7", "/dev/sda8")
        self.assertEqual((third["root"], third["verity"]), ("/dev/sda5", "/dev/sda6"))

    def test_the_flashed_slot_is_never_a_target_again(self):
        # Reverted to A after B's trial boot failed: the empty C is next, not A.
        reverted = self._target(_portable(b_label="AppMageOS_0.3.1"), "/dev/sda2", "/dev/sda3")
        self.assertEqual(reverted["root"], "/dev/sda7")
        for active in ("/dev/sda5", "/dev/sda7"):
            other = self._target(_portable("AppMageOS_0.3.0", "AppMageOS_0.3.1", "AppMageOS_0.3.2"),
                                 active, {"/dev/sda5": "/dev/sda6", "/dev/sda7": "/dev/sda8"}[active])
            self.assertNotEqual(other["root"], "/dev/sda2")

    def test_two_slot_installs_still_alternate(self):
        for a_size, b_size, v_size in ((5_661_839_360, 6 * GIB, 64 * MIB), (12 * GIB, 12 * GIB, 256 * MIB),
                                       (10 * GIB, 10 * GIB, 128 * MIB)):
            parts = [_part("/dev/vda2", R, "AppMageOS_0.2.0", a_size), _part("/dev/vda3", V, "v", v_size),
                     _part("/dev/vda4", R, "AppMageOS_0.3.0", b_size), _part("/dev/vda5", V, "v", v_size)]
            for p in parts:
                p["disk"] = "/dev/vda"
            with self.subTest(size=b_size):
                self.assertEqual(self._target(parts, "/dev/vda2", "/dev/vda3")["root"], "/dev/vda4")
                self.assertEqual(self._target(parts, "/dev/vda4", "/dev/vda5")["root"], "/dev/vda2")

    def test_a_portable_transfer_targets_slot_b(self):
        parts = _portable()
        sizes = {p["path"]: p["_size"] for p in parts}
        su.TXN_FILE.write_text(json.dumps({"state": "AVAILABLE", "manifest": SlotSizesAcceptedTests.MANIFEST}))
        self.svc.download_manager._create.return_value = json.dumps({"jobId": "job-1"})
        with mock.patch.object(self.eng, "_is_dev_image", return_value=False), \
             mock.patch.object(su, "_portal_base", return_value="http://portal.test"), \
             mock.patch.object(su, "_lsblk_parts", return_value=parts), \
             mock.patch.object(su, "_blk_bytes", side_effect=lambda path: sizes[path]), \
             mock.patch.object(self.eng, "_active_pair",
                               return_value={"root": "/dev/sda2", "verity": "/dev/sda3", "roothash": "00" * 32}), \
             mock.patch.object(self.eng, "_prune_stale_ukis_for") as prune, \
             mock.patch.object(self.eng, "_running_version", return_value="0.3.0"), \
             mock.patch.object(su.shutil, "disk_usage", return_value=mock.Mock(free=10 ** 12)):
            self.eng.start_update(None)
        txn = self.eng._txn()
        self.assertEqual(txn["state"], "TRANSFERRING_ROOT")
        self.assertEqual((txn["targetRootPartition"], txn["targetVerityPartition"]), ("/dev/sda5", "/dev/sda6"))
        # The running slot (the previous good release) is what the UKI prune keeps.
        self.assertEqual(prune.call_args.args[1]["root"], "/dev/sda2")


class OtherDriveTests(unittest.TestCase):
    """A second drive with AppMageOS, such as the stick it was installed from, is never written to. The rows are what
    lsblk of util-linux 2.42 really prints for these columns: flat, no "children"."""

    setUp = SystemUpdateTests.setUp
    tearDown = SystemUpdateTests.tearDown
    HASH = "ab" * 16 + "cd" * 16

    def _pair(self, below_root, shape="flat", stick=True):
        data, verity = su._halves(self.HASH)
        def row(disk, number, ptype, uuid, separator=""):
            return {"path": f"/dev/{disk}{separator}{number}", "parttype": ptype, "partuuid": uuid, "partlabel": "x", "size": "10G", "type": "part", "pkname": disk}
        # The names sort so that the stick comes first, and its spare slots are the larger ones.
        drives = {"nvme0n1": [row("nvme0n1", 2, R, data, "p"), row("nvme0n1", 3, V, verity, "p"), row("nvme0n1", 4, R, "0" * 8, "p"), row("nvme0n1", 5, V, "1" * 8, "p")]}
        if stick:
            drives = {"sda": [row("sda", 2, R, data), row("sda", 3, V, verity), row("sda", 4, R, "2" * 8), row("sda", 5, V, "3" * 8)], **drives}
        tops = [{"path": f"/dev/{name}", "type": "disk", "pkname": None} for name in drives]
        rows = [{**top, "children": drives[name]} for top, name in zip(tops, drives)] if shape == "tree" else \
            [entry for top, name in zip(tops, drives) for entry in [top, *drives[name]]]
        def run(args, **_kw):
            self.assertIn("PKNAME", args[args.index("-o") + 1])
            return mock.Mock(stdout=json.dumps({"blockdevices": rows}))
        with mock.patch.object(su.subprocess, "run", side_effect=run), \
             mock.patch.object(su, "_cmdline_roothash", return_value=self.HASH), \
             mock.patch.object(su, "_root_partitions", return_value=below_root, create=True), \
             mock.patch.object(su, "_blk_bytes", side_effect=lambda path: (12 if "sda" in path else 10) * GIB):
            return self.eng._active_pair(), self.eng._inactive_pair()

    def test_the_target_is_on_the_drive_the_system_runs_from(self):
        nvme, stick = {"/dev/nvme0n1p2", "/dev/nvme0n1p3"}, {"/dev/sda2", "/dev/sda3"}
        for shape in ("flat", "tree"):
            with self.subTest(shape=shape):
                active, target = self._pair(nvme, shape)
                self.assertEqual((active["root"], active["verity"]), ("/dev/nvme0n1p2", "/dev/nvme0n1p3"))
                self.assertEqual((target["root"], target["verity"]), ("/dev/nvme0n1p4", "/dev/nvme0n1p5"))
                active, target = self._pair(stick, shape)
                self.assertEqual((active["root"], target["root"], target["verity"]), ("/dev/sda2", "/dev/sda4", "/dev/sda5"))

    def test_nothing_is_written_when_the_running_drive_cannot_be_told(self):
        with self.assertRaisesRegex(RuntimeError, "told apart"):
            self._pair(set())
        active, target = self._pair(set(), stick=False)  # one drive needs no telling apart
        self.assertEqual((active["root"], target["root"]), ("/dev/nvme0n1p2", "/dev/nvme0n1p4"))


class FailureCodeTests(unittest.TestCase):
    """The session gets a reason code, never Root1's own text."""

    setUp = SystemUpdateTests.setUp
    tearDown = SystemUpdateTests.tearDown

    def _failed(self, payload):
        self.eng._set_txn(state="VERIFYING", targetVersion="0.2.1")
        self.eng.finalize_result(json.dumps({"ok": False, **payload}), None)
        return json.loads(self.eng.update_status(None))

    def test_status_and_signal_carry_the_code_and_not_the_text(self):
        status = self._failed({"code": "verify", "message": "objcopy: secret detail"})
        self.assertEqual((status["state"], status["failureCode"]), ("FAILED", "verify"))
        self.assertNotIn("objcopy", json.dumps(status))
        signal = [json.loads(p) for k, p in self.svc.signals if k == "failed"][-1]
        self.assertEqual(signal, {"code": "verify"})
        self.assertIn("objcopy", su.HISTORY_FILE.read_text())
        self.assertEqual(self.svc.log.event.call_args.args[1], "system_update.failed")

    def test_an_unknown_or_missing_code_reads_as_failed(self):
        for payload in ({"message": "x"}, {"code": "surprise", "message": "x"}):
            self.assertEqual(self._failed(payload)["failureCode"], "failed")

    def test_the_finalize_worker_only_sends_known_codes(self):
        import ast
        tree = ast.parse((ROOT / "mkosi.extra/usr/lib/appmage/appmage-os-update-finalize").read_text())
        calls = [n for n in ast.walk(tree) if isinstance(n, ast.Call) and getattr(n.func, "id", "") == "report"
                 and n.args and getattr(n.args[0], "value", None) is False]
        self.assertGreater(len(calls), 8)
        for call in calls:
            for node in ast.walk(call.args[2]) if len(call.args) > 2 else ():
                if isinstance(node, ast.Constant) and node.value not in {None, "curl", "errno"} and isinstance(node.value, str):
                    self.assertIn(node.value, su.FAILURE_CODES)


class ChunkStoreTests(unittest.TestCase):
    """Space check before the download, and an empty cache after a commit."""

    setUp = SystemUpdateTests.setUp
    tearDown = SystemUpdateTests.tearDown
    MANIFEST = SlotSizesAcceptedTests.MANIFEST
    _start = SlotSizesAcceptedTests._start
    free = 10 ** 12

    def test_refuses_with_a_clear_message_when_var_cannot_hold_the_download(self):
        self.free = 2 * 1000 ** 3  # the manifest payload is 3.4 GB
        txn = self._start(10 * GIB, 128 * MIB)
        self.assertEqual(txn["state"], "FAILED")
        self.assertIn("Not enough free space to download this update", txn["failureMessage"])
        self.assertIn("4.5 GB", txn["failureMessage"])  # 3.44 GB + 1 GiB margin
        self.svc.download_manager._create.assert_not_called()

    def test_uses_the_check_time_estimate_when_there_is_one(self):
        self.free = 2 * 1000 ** 3
        su.TXN_FILE.write_text(json.dumps({"state": "AVAILABLE", "manifest": self.MANIFEST,
                                           "downloadBytesEstimate": 200 * MIB}))
        with mock.patch.object(su.shutil, "disk_usage", return_value=mock.Mock(free=self.free)):
            message = self.eng._chunk_store_shortfall(self.eng._txn(), self.MANIFEST)
        self.assertIsNone(message)

    def test_a_committed_update_empties_the_chunk_store(self):
        store = pathlib.Path(self.tmp.name) / "chunk-store"
        (store / "ab12").mkdir(parents=True)
        (store / "ab12" / "ab12cd.cacnk").write_bytes(b"x")
        su.TXN_FILE.write_text(json.dumps({"state": "TRANSFERRING_VERITY", "targetVersion": "0.3.1",
                                           "releaseSequence": 31}))
        with mock.patch.object(su, "CHUNK_STORE", store), mock.patch.object(self.eng, "_arm_next_boot"):
            self.eng.finalize_result(json.dumps({"ok": True}), None)
        self.assertEqual(self.eng._txn()["state"], "READY_TO_RESTART")
        self.assertTrue(store.is_dir())
        self.assertEqual(list(store.iterdir()), [])

    def test_a_failed_finalize_keeps_the_chunks_for_a_retry(self):
        store = pathlib.Path(self.tmp.name) / "chunk-store"
        store.mkdir()
        (store / "chunk").write_bytes(b"x")
        su.TXN_FILE.write_text(json.dumps({"state": "TRANSFERRING_VERITY", "targetVersion": "0.3.1"}))
        with mock.patch.object(su, "CHUNK_STORE", store):
            self.eng.finalize_result(json.dumps({"ok": False, "message": "bad"}), None)
        self.assertEqual([e.name for e in store.iterdir()], ["chunk"])


if __name__ == "__main__":
    unittest.main()
