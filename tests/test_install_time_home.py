"""The installer creates the first person's home on the target while
the person is present, so no password is staged for the first boot
(machine-groups-and-sync.md §22.5).

Mechanism under test: a second, transient systemd-homed for the target
(SYSTEMD_HOME_DEBUG_SUFFIX, the upstream way to run a second instance), whose
mount namespace sees only the target's /home, homed record and key directory
and blob cache, and no host key directory. The target key pair is completed
first; success means a verified, target-signed record, not just files.

This is the only way the first person is made: there is
no password hand-over to the first boot and no fallback. The first boot only
checks the created home and finishes the system settings.

disk-encryption-and-home-storage.md §5.5: the home is a homed btrfs
subvolume home in the shared var space; there is no per-home LUKS image, loop
device, mapping or recovery key any more.
"""
import base64
import contextlib
import hashlib
import importlib.machinery
import importlib.util
import json
import pathlib
import shutil
import stat
import subprocess
import tempfile
import unittest
from unittest import mock

from tests.installer_test_support import load_installer
ROOT = pathlib.Path(__file__).resolve().parents[1]
INSTALLER = load_installer("appmage_installerd_install_time_home")


@contextlib.contextmanager
def _var_as_is(var_mount):
    """These tests exercise homed and the account, not mounts: the host-namespace
    remount (var_in_host_namespace, tested in test_install_time_home) yields the
    var itself here."""
    yield var_mount


INSTALLER._real_var_in_host_namespace = INSTALLER.var_in_host_namespace


def setUpModule():
    patcher = mock.patch.object(INSTALLER, "var_in_host_namespace", _var_as_is)
    patcher.start()
    unittest.addModuleCleanup(patcher.stop)


PASSWORD = "correct horse battery staple"
SENTINEL = "SENTINEL-c0ffee"
PROFILE = {
    "username": "meera", "fullName": "Meera", "computerName": "meera-laptop",
    "language": "en_US.UTF-8", "keyboard": "us", "timezone": "UTC",
}
STAGED = {"userName": "meera", "uid": 1000, "realName": "Meera", "storage": "subvolume", "imagePath": "/home/meera.homedir"}
USERCTL = "/usr/lib/appmage/appmage-userctl"


def load_firstboot():
    path = ROOT / "mkosi.extra/usr/lib/appmage/appmage-firstboot"
    loader = importlib.machinery.SourceFileLoader("appmage_firstboot_under_test", str(path))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


def all_bytes(directory):
    return b"".join(p.read_bytes() for p in pathlib.Path(directory).rglob("*") if p.is_file())
ENSURE_KEY = ROOT / "mkosi.extra/usr/lib/appmage/ensure-homed-signing-key"
SUFFIX = "appmageinstall"
REAL_RUN = subprocess.run


def sign_record(key_dir, record):
    """What homed does: sign the signable text with local.private."""
    key_dir = pathlib.Path(key_dir)
    with tempfile.TemporaryDirectory() as scratch:
        text = pathlib.Path(scratch) / "text"
        text.write_bytes(INSTALLER.homed_record.canonical(record))
        signature = REAL_RUN(["openssl", "pkeyutl", "-sign", "-inkey", str(key_dir / "local.private"), "-rawin", "-in", str(text)],
                             capture_output=True, check=True).stdout
    return {**record, "signature": [{"data": base64.b64encode(signature).decode(), "key": (key_dir / "local.public").read_text()}]}


def fake_hash(password):
    return "$fake$" + hashlib.sha256(password.encode()).hexdigest()


def fake_crypt(password, hashed):
    """Stands in for libcrypt's crypt_ra (not on every test host)."""
    return hashed == fake_hash(password)


class FakeTarget:
    """Stands in for systemd-run/systemctl/btrfs and the installer homed.
    ensure-homed-signing-key and openssl are real. Each userctl attempt
    behaves as listed: ok, fail, timeout, bad-signature, ok-but-stale.
    record_passphrase is the password the created record's hash matches
    (fake_crypt)."""

    def __init__(self, var, attempts=("ok",), start_rc=0, stop_rc=0, stop_timeout=False,
                 still_active=False, on_create=None, launch_timeouts=0,
                 states=(), reset_rc=0, record_passphrase=PASSWORD):
        self.record_passphrase = record_passphrase
        self.launch_timeouts = launch_timeouts
        self.states = list(states)
        self.reset_rc = reset_rc
        self.var = pathlib.Path(var)
        self.attempts = list(attempts)
        self.start_rc, self.stop_rc, self.stop_timeout = start_rc, stop_rc, stop_timeout
        self.still_active = still_active
        self.on_create = on_create
        self.calls = []

    def _home(self, signed=True):
        (self.var / "home/meera.homedir").mkdir(exist_ok=True)
        (self.var / "home/meera.homedir/.identity").write_text("{}")
        key_dir = self.var / "lib/systemd/home"
        record = {**STAGED, "memberOf": ["users", "wheel"],
                  "privileged": {"hashedPassword": [fake_hash(self.record_passphrase)]},
                  "binding": {"live-machine-id": {"storage": "subvolume", "imagePath": "/home/meera.homedir"}}}
        record = sign_record(key_dir, record)
        if not signed:
            record["memberOf"] = ["users", "wheel", "tampered"]
        (key_dir / "meera.identity").write_text(json.dumps(record))

    def __call__(self, args, **kwargs):
        args = [str(a) for a in args]
        self.calls.append((args, kwargs.get("input"), kwargs.get("env")))
        if args[0] == INSTALLER.ENSURE_HOMED_KEY:
            return REAL_RUN([str(ENSURE_KEY), *args[1:]], capture_output=True, check=False)
        if args[0] == "openssl":
            return REAL_RUN(args, **kwargs)
        if args[0] == "systemd-run":
            if self.launch_timeouts:
                self.launch_timeouts -= 1
                raise subprocess.TimeoutExpired(args, 60)
            return subprocess.CompletedProcess(args, self.start_rc, "", "")
        if args[:2] == ["systemctl", "reset-failed"]:
            return subprocess.CompletedProcess(args, self.reset_rc, b"", b"")
        if args[:2] == ["systemctl", "show"]:
            return subprocess.CompletedProcess(args, 0, "loaded\n", "")
        if args[:3] == ["btrfs", "subvolume", "show"]:
            return subprocess.CompletedProcess(args, 1, b"", b"")
        if args[:2] == ["systemctl", "stop"]:
            if self.stop_timeout:
                raise subprocess.TimeoutExpired(args, 120)
            return subprocess.CompletedProcess(args, self.stop_rc, b"", b"")
        if args[:2] == ["systemctl", "is-active"]:
            if self.states:
                state = self.states.pop(0)
            else:
                state = "active" if self.still_active else "inactive"
            return subprocess.CompletedProcess(args, 0 if state == "active" else 3, state + "\n", "")
        if args[0] == USERCTL:
            if self.on_create:
                self.on_create()
            mode = self.attempts.pop(0) if self.attempts else "ok"
            if mode in ("ok", "ok-but-stale"):
                self._home()
                if mode == "ok-but-stale":
                    (self.var / "home/.meera.homedir.stale-1").write_bytes(b"x")
                return subprocess.CompletedProcess(args, 0, "", "")
            if mode == "bad-signature":
                self._home(signed=False)
                return subprocess.CompletedProcess(args, 0, "", "")
            (self.var / "home/meera.homedir").mkdir(exist_ok=True)
            (self.var / "home/meera.homedir/partial").write_bytes(b"partial")
            if mode == "timeout":
                raise subprocess.TimeoutExpired(args, 900)
            return subprocess.CompletedProcess(args, 4, "", "")
        raise AssertionError(f"unexpected command {args}")

    def started_units(self):
        return [next(a.split("=", 1)[1] for a in args if a.startswith("--unit=")) for args, *_ in self.calls if args[0] == "systemd-run"]

    def stopped_units(self):
        return [args[2] for args, *_ in self.calls if args[:2] == ["systemctl", "stop"]]

    def creates(self):
        return [c for c in self.calls if c[0][0] == USERCTL]


class InstallTimeHomeBase(unittest.TestCase):
    def setUp(self):
        self.var = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.var, ignore_errors=True)
        self.provision_dir = self.var / "lib/appmage/provisioning"

    def provision(self, fake, password=PASSWORD):
        with mock.patch.object(INSTALLER.subprocess, "run", side_effect=fake), \
                mock.patch.object(INSTALLER, "_crypt_matches", side_effect=fake_crypt), \
                mock.patch.object(INSTALLER.time, "sleep"), \
                mock.patch.object(INSTALLER, "LOG"):
            INSTALLER.provision_first_person(self.var, PROFILE, password)

    def test_no_recovery_key_or_luks_reaches_userctl(self):
        # §5.5: the recovery key is this computer's (the encrypted var's), never a home's.
        fake = FakeTarget(self.var)
        self.provision(fake)
        (_args, stdin, _env), = fake.creates()
        payload = json.loads(stdin)
        self.assertNotIn("recoveryKey", payload)
        self.assertEqual(payload["storage"], "subvolume")
        self.assertNotIn("diskSize", payload)
        source = (ROOT / "mkosi.extra/usr/lib/appmage/appmage-installerd.py").read_text()
        for gone in ('"storage": "luks"', "mapper_path", "target_home_accepts_password", "losetup", "home_sizing",
                     "first_home_room_problem", "HOME_SPACE_TOO_SMALL", "USERCTL_NO_SPACE"):
            self.assertNotIn(gone, source)

    def test_each_plan_reply_carries_its_own_key_once(self):
        reply = json.loads(INSTALLER.plan_reply({"planId": "p"}, "k"))
        self.assertEqual(reply, {"planId": "p", "recoveryKey": "k"})
        # No encrypted var, no key and no field.
        self.assertEqual(json.loads(INSTALLER.plan_reply({"planId": "p"}, None)), {"planId": "p"})
        source = (ROOT / "mkosi.extra/usr/lib/appmage/appmage-installerd.py").read_text()
        # Every plan kind gets its key from plan_key (a re-plan keeps it) and keeps
        # it in memory with the password.
        self.assertEqual(source.count('"_recoveryKey": key, **key_private, **self.carried(profile_json, sender), **carry}'), 2)
        # A reinstall that keeps the account, or a plan without a new encrypted var, makes no key.
        self.assertIn('profile, kept=bool(kept),\n                                                     enabled=mode_arg == "reset" and encryption["enabled"])', source)
        self.assertEqual(source.count("return recovery_key.make(), private"), 1)
        self.assertEqual(source.count("return plan_reply("), 4)

    def reset(self):
        shutil.rmtree(self.var)
        self.var.mkdir()

    def metadata(self):
        return json.loads((self.provision_dir / "firstboot-provision.json").read_text())

    def snapshot(self):
        return {str(p.relative_to(self.var)): p.read_bytes() for p in self.var.rglob("*") if p.is_file()}


class InstallTimeHomeTest(InstallTimeHomeBase):
    def test_install_time_creation_is_the_only_path(self):
        source = pathlib.Path(INSTALLER.__file__).read_text()
        for gone in ("APPMAGE_INSTALL_TIME_HOME", "install_time_home_enabled", "stage_first_password",
                     "systemd-creds", "firstboot-password", "obfuscation"):
            self.assertNotIn(gone, source)
        with mock.patch.object(INSTALLER, "create_first_home_on_target", return_value=STAGED) as create:
            INSTALLER.provision_first_person(self.var, PROFILE, PASSWORD)
        create.assert_called_once_with(self.var, PROFILE, PASSWORD, None, None)
        with self.assertRaises(ValueError):
            INSTALLER.write_firstboot_provision(self.provision_dir, PROFILE, None)
        with self.assertRaises(ValueError):
            INSTALLER.write_firstboot_provision(self.provision_dir, PROFILE, {"state": "secret", "staged": STAGED})

    def test_the_installer_homed_sees_only_the_target_and_no_host_key(self):
        args = INSTALLER.installer_homed_command(self.var, "appmage-installer-homed-x")
        self.assertEqual(args[0], "systemd-run")
        self.assertEqual(args[-1], "/usr/lib/systemd/systemd-homed")
        self.assertIn("--service-type=dbus", args)
        self.assertIn(f"--property=BusName=org.freedesktop.home1.{SUFFIX}", args)
        self.assertIn(f"--setenv=SYSTEMD_HOME_DEBUG_SUFFIX={SUFFIX}", args)
        self.assertIn(f"--property=BindPaths={self.var}/home:/home", args)
        self.assertIn(f"--property=BindPaths={self.var}/lib/systemd/home:/var/lib/systemd/home", args)
        self.assertIn(f"--property=BindPaths={self.var}/cache/systemd/home:/var/cache/systemd/home", args)
        self.assertIn("--property=TemporaryFileSystem=/run/systemd/home /run/systemd/userdb", args)
        # Every directory upstream homed searches for keys (homed-manager.c
        # KEY_PATHS_NULSTR), other than the bound target directory, is hidden
        # (/run/systemd/home is the private tmpfs above).
        inaccessible = next(a for a in args if a.startswith("--property=InaccessiblePaths="))
        for directory in ("/etc/systemd/home", "/usr/local/lib/systemd/home", "/usr/lib/systemd/home"):
            self.assertIn(f"-{directory}", inaccessible.removeprefix("--property=InaccessiblePaths=").split())

    def test_success_is_a_verified_target_signed_home_and_no_secret(self):
        fake = FakeTarget(self.var)
        self.provision(fake)
        record = self.metadata()
        self.assertEqual(record["installHome"], {"state": "created", "staged": STAGED})
        self.assertNotIn("secret", record)
        self.assertEqual(sorted(p.name for p in self.provision_dir.iterdir()), ["firstboot-provision.json"])
        self.assertNotIn(PASSWORD.encode(), all_bytes(self.var))
        self.assertTrue(INSTALLER.target_key_pair_matches(self.var / "lib/systemd/home"))
        self.assertTrue(INSTALLER.verify_target_home(self.var, STAGED))
        (args, stdin, env), = fake.creates()
        self.assertEqual(args, [USERCTL, "create", "meera"])
        payload = json.loads(stdin)
        self.assertEqual((payload["password"], payload["storage"], payload["uid"], payload["staged"]), (PASSWORD, "subvolume", 1000, STAGED))
        self.assertEqual(env["SYSTEMD_HOME_DEBUG_SUFFIX"], SUFFIX)
        self.assertEqual(env["APPMAGE_HOME_TARGET_VAR"], str(self.var))
        for args, _stdin, _env in fake.calls:
            self.assertFalse(any(PASSWORD in a for a in args), f"password in argv: {args[0]}")
        self.assertEqual(fake.started_units(), fake.stopped_units())

    def test_the_secret_free_checkpoint_is_durable_before_anything_is_created(self):
        seen = []
        fake = FakeTarget(self.var, on_create=lambda: seen.append(self.metadata()))
        self.provision(fake)
        self.assertEqual(seen[0]["installHome"], {"state": "creating", "staged": STAGED})
        self.assertNotIn("secret", seen[0])

    def test_files_alone_are_not_success_the_signature_must_verify(self):
        fake = FakeTarget(self.var, attempts=("bad-signature", "ok"))
        self.provision(fake)
        self.assertEqual(len(fake.creates()), 2)
        self.assertEqual(self.metadata()["installHome"]["state"], "created")
        self.reset()
        with self.assertRaises(RuntimeError):
            self.provision(FakeTarget(self.var, attempts=("bad-signature", "bad-signature")))
        self.assertFalse((self.var / "home/meera.homedir").exists())

    def test_a_record_signed_by_another_key_does_not_verify(self):
        self.provision(FakeTarget(self.var))
        other = self.var / "other-keys"
        REAL_RUN([str(ENSURE_KEY), str(other)], check=True)
        identity = self.var / "lib/systemd/home/meera.identity"
        record = json.loads(identity.read_text())
        identity.write_text(json.dumps(sign_record(other, {k: v for k, v in record.items() if k != "signature"})))
        self.assertFalse(INSTALLER.verify_target_home(self.var, STAGED))

    def test_signable_text_keeps_utf8_sorts_keys_and_drops_unsigned_sections(self):
        text = INSTALLER.homed_record.canonical({"realName": "Mīra", "b": 1, "a": [1, True],
                                               "binding": {"x": 1}, "status": {}, "secret": {}, "signature": []})
        self.assertEqual(text, '{"a":[1,true],"b":1,"realName":"Mīra"}'.encode())

    def test_a_failed_attempt_is_cleaned_and_retried(self):
        fake = FakeTarget(self.var, attempts=("fail", "ok"))
        self.provision(fake)
        self.assertEqual(len(fake.started_units()), 2)
        self.assertEqual(fake.started_units(), fake.stopped_units())
        self.assertEqual(self.metadata()["installHome"]["state"], "created")

    def test_a_timed_out_attempt_is_cleaned_and_retried(self):
        fake = FakeTarget(self.var, attempts=("timeout", "ok"))
        self.provision(fake)
        self.assertEqual(fake.started_units(), fake.stopped_units())
        self.assertTrue(INSTALLER.verify_target_home(self.var, STAGED))

    def test_a_persistent_failure_fails_visibly_and_leaves_nothing_it_made(self):
        fake = FakeTarget(self.var, attempts=("fail", "fail"))
        with self.assertRaises(RuntimeError) as caught:
            self.provision(fake)
        self.assertNotIn(PASSWORD, str(caught.exception))
        self.assertIn("account", str(caught.exception))
        for name in ("home/meera.homedir", "lib/systemd/home/meera.identity", "lib/systemd/home/local.private",
                     "lib/systemd/home/local.public", "lib/appmage/provisioning/firstboot-provision.json"):
            self.assertFalse((self.var / name).exists(), name)
        self.assertEqual(fake.started_units(), fake.stopped_units())

    def test_a_homed_that_cannot_start_fails_visibly(self):
        fake = FakeTarget(self.var, start_rc=1)
        with self.assertRaises(RuntimeError):
            self.provision(fake)
        self.assertEqual(fake.creates(), [])
        self.assertFalse((self.provision_dir / "firstboot-provision.json").exists())

    def test_a_stop_that_fails_or_times_out_is_a_cleanup_error_never_retried(self):
        for kwargs in ({"stop_rc": 1}, {"still_active": True}, {"stop_timeout": True}):
            with self.subTest(**kwargs):
                self.reset()
                fake = FakeTarget(self.var, attempts=("fail", "ok"), **kwargs)
                with self.assertRaises(INSTALLER.FirstHomeCleanupError):
                    self.provision(fake)
                self.assertEqual(len(fake.creates()), 1, "no retry over an unconfirmed stop")

    def test_a_launch_timeout_still_gets_a_confirmed_stop_before_retry(self):
        fake = FakeTarget(self.var, launch_timeouts=1)
        self.provision(fake)
        units = fake.started_units()
        self.assertEqual(len(units), 2)
        self.assertEqual(fake.stopped_units(), units, "the timed-out launch was stopped by name")
        self.assertEqual(len(fake.creates()), 1)
        self.reset()
        fake = FakeTarget(self.var, launch_timeouts=1, stop_rc=1)
        with self.assertRaises(INSTALLER.FirstHomeCleanupError):
            self.provision(fake)
        self.assertEqual(len(fake.started_units()), 1, "no retry over an unconfirmed stop")

    def test_only_inactive_or_a_reset_failed_unit_counts_as_stopped(self):
        # failed -> reset-failed succeeds -> inactive: stopped.
        self.provision(FakeTarget(self.var, states=["failed", "failed", "inactive"]))
        for states, reset_rc in ((["failed", "failed", "failed"], 0), (["failed", "failed"], 1),
                                 (["unknown", "unknown"], 0), (["activating", "activating"], 0)):
            with self.subTest(states=states, reset_rc=reset_rc):
                self.reset()
                with self.assertRaises(INSTALLER.FirstHomeCleanupError):
                    self.provision(FakeTarget(self.var, states=list(states), reset_rc=reset_rc))

    def test_success_needs_no_new_leftovers(self):
        fake = FakeTarget(self.var, attempts=("ok-but-stale", "ok"))
        self.provision(fake)
        self.assertEqual(len(fake.creates()), 2, "the first result was not accepted")
        self.assertFalse(list((self.var / "home").glob(".meera.home*.stale-*")))

    def test_a_resume_needs_a_valid_checkpoint_phase(self):
        self.provision(FakeTarget(self.var))
        for state in ("bogus", None):
            with self.subTest(state=state):
                record = self.metadata()
                record["installHome"] = {"state": state, "staged": STAGED}
                (self.provision_dir / "firstboot-provision.json").write_text(json.dumps(record))
                rerun = FakeTarget(self.var)
                with self.assertRaises(RuntimeError):
                    self.provision(rerun)
                self.assertEqual(rerun.creates(), [])

    def test_a_resume_needs_no_leftovers(self):
        real_write = INSTALLER.write_firstboot_provision

        def failing_created(provision_dir, profile, install_home):
            if install_home["state"] == "created":
                raise OSError("disk full")
            return real_write(provision_dir, profile, install_home)

        with mock.patch.object(INSTALLER, "write_firstboot_provision", side_effect=failing_created):
            with self.assertRaises(OSError):
                self.provision(FakeTarget(self.var))
        (self.var / "home/.meera.homedir.stale-9").write_bytes(b"x")
        with self.assertRaises(RuntimeError):
            self.provision(FakeTarget(self.var))
        self.assertEqual(self.metadata()["installHome"]["state"], "creating")

    def test_retained_stale_leftovers_are_refused_and_untouched(self):
        (self.var / "home").mkdir(parents=True)
        stale = self.var / "home/.meera.homedir.stale-1700000000"
        stale.write_bytes(b"old files")
        fake = FakeTarget(self.var)
        with self.assertRaises(RuntimeError):
            self.provision(fake)
        self.assertEqual(stale.read_bytes(), b"old files")
        self.assertFalse(any(c[0][0] in ("systemd-run", USERCTL) for c in fake.calls))

    def test_an_existing_home_on_the_target_is_refused_and_untouched(self):
        (self.var / "home").mkdir(parents=True)
        existing = self.var / "home/meera.homedir"
        existing.mkdir()
        (existing / "notes.txt").write_bytes(b"someone's files")
        fake = FakeTarget(self.var)
        with self.assertRaises(RuntimeError):
            self.provision(fake)
        self.assertEqual((existing / "notes.txt").read_bytes(), b"someone's files")
        self.assertFalse(any(c[0][0] in ("systemd-run", USERCTL) for c in fake.calls))

    def test_retained_data_survives_a_failed_install_byte_for_byte(self):
        key_dir = self.var / "lib/systemd/home"
        REAL_RUN([str(ENSURE_KEY), str(key_dir)], check=True)
        (self.var / "home").mkdir(parents=True)
        (self.var / "home/ravi.homedir").mkdir()
        (self.var / "home/ravi.homedir/notes.txt").write_bytes(b"ravi's home")
        (key_dir / "ravi.identity").write_text('{"userName":"ravi"}')
        before = self.snapshot()
        with self.assertRaises(RuntimeError):
            self.provision(FakeTarget(self.var, attempts=("fail", "fail")))
        self.assertEqual(self.snapshot(), before)

    def test_partial_retained_key_material_is_completed_before_homed_signs(self):
        key_dir = self.var / "lib/systemd/home"
        key_dir.mkdir(parents=True)
        (key_dir / "local.public").write_text("not a key\n")
        self.provision(FakeTarget(self.var))
        self.assertTrue(INSTALLER.target_key_pair_matches(key_dir))
        self.assertTrue(INSTALLER.verify_target_home(self.var, STAGED))

    def test_a_retained_private_key_is_kept_and_its_public_key_derived(self):
        key_dir = self.var / "lib/systemd/home"
        REAL_RUN([str(ENSURE_KEY), str(key_dir)], check=True)
        private = (key_dir / "local.private").read_bytes()
        (key_dir / "local.public").unlink()
        self.provision(FakeTarget(self.var))
        self.assertEqual((key_dir / "local.private").read_bytes(), private)
        self.assertTrue(INSTALLER.verify_target_home(self.var, STAGED))

    def test_an_interrupted_publication_resumes_by_verification_and_never_creates_again(self):
        real_write = INSTALLER.write_firstboot_provision

        def failing_created(provision_dir, profile, install_home):
            if install_home["state"] == "created":
                raise OSError("disk full")
            return real_write(provision_dir, profile, install_home)

        with mock.patch.object(INSTALLER, "write_firstboot_provision", side_effect=failing_created):
            with self.assertRaises(OSError):
                self.provision(FakeTarget(self.var))
        self.assertEqual(self.metadata()["installHome"]["state"], "creating")
        self.assertTrue(INSTALLER.verify_target_home(self.var, STAGED), "the complete home stays")
        rerun = FakeTarget(self.var)
        self.provision(rerun)
        self.assertEqual(rerun.creates(), [])
        self.assertEqual(self.metadata()["installHome"], {"state": "created", "staged": STAGED})

    def interrupt_after_creation(self, record_passphrase=PASSWORD):
        real_write = INSTALLER.write_firstboot_provision

        def failing_created(provision_dir, profile, install_home):
            if install_home["state"] == "created":
                raise OSError("disk full")
            return real_write(provision_dir, profile, install_home)

        with mock.patch.object(INSTALLER, "write_firstboot_provision", side_effect=failing_created):
            with self.assertRaises(OSError):
                self.provision(FakeTarget(self.var, record_passphrase=record_passphrase))

    def test_a_resume_needs_the_password_of_the_existing_record(self):
        # homed's own check (user_record_test_password): the typed password matches one of the
        # record's hashed passwords. No loop device or LUKS test any more.
        self.interrupt_after_creation()
        rerun = FakeTarget(self.var)
        self.provision(rerun)
        self.assertEqual(rerun.creates(), [])
        self.assertFalse(any(c[0][0] in ("cryptsetup", "losetup") for c in rerun.calls))
        for call_args, _stdin, env in rerun.calls:
            self.assertFalse(any(PASSWORD in a for a in call_args))
        self.assertEqual(self.metadata()["installHome"]["state"], "created")

    def test_a_resume_only_verifies_the_existing_password_without_a_minimum(self):
        # New passwords need 10 characters; an existing partly set-up home's
        # password (e.g. from an older installer) only has to match.
        self.interrupt_after_creation(record_passphrase="pw12")
        rerun = FakeTarget(self.var)
        self.provision(rerun, password="pw12")
        self.assertEqual(rerun.creates(), [])
        self.assertEqual(self.metadata()["installHome"]["state"], "created")

    def test_a_new_account_needs_the_minimum_password_length(self):
        fake = FakeTarget(self.var)
        with self.assertRaises(INSTALLER.ProfileError) as raised:
            self.provision(fake, password="short-pw")
        self.assertEqual(raised.exception.code, "PASSWORD_TOO_SHORT")
        self.assertEqual(fake.creates(), [])

    def test_a_resume_with_another_password_is_refused_and_overwrites_nothing(self):
        self.interrupt_after_creation(record_passphrase="the password chosen earlier")
        before = self.snapshot()
        rerun = FakeTarget(self.var)
        with mock.patch.object(INSTALLER.subprocess, "run", side_effect=rerun), \
                mock.patch.object(INSTALLER, "_crypt_matches", side_effect=fake_crypt), \
                mock.patch.object(INSTALLER.time, "sleep"), \
                self.assertLogs("appmage-installerd", level="DEBUG") as logs:
            INSTALLER.LOG.debug("start")
            with self.assertRaises(RuntimeError) as raised:
                INSTALLER.provision_first_person(self.var, PROFILE, PASSWORD)
        self.assertEqual(str(raised.exception), INSTALLER.PARTIAL_ACCOUNT_PASSWORD_MESSAGE)
        self.assertIn("enter the password you chose earlier, or start over", str(raised.exception))
        self.assertEqual(rerun.creates(), [])
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.metadata()["installHome"]["state"], "creating")
        self.assertFalse(any(PASSWORD in line for line in logs.output))
        self.assertNotIn(PASSWORD, str(raised.exception))
        for call_args, *_ in rerun.calls:
            self.assertFalse(any(PASSWORD in a for a in call_args))

    def test_a_password_check_that_cannot_run_refuses_the_resume(self):
        self.interrupt_after_creation()
        rerun = FakeTarget(self.var)
        with mock.patch.object(INSTALLER.subprocess, "run", side_effect=rerun), \
                mock.patch.object(INSTALLER, "_crypt_matches", side_effect=OSError(2, "no libcrypt")), \
                mock.patch.object(INSTALLER.time, "sleep"), mock.patch.object(INSTALLER, "LOG"):
            with self.assertRaises(RuntimeError) as raised:
                INSTALLER.provision_first_person(self.var, PROFILE, PASSWORD)
        self.assertEqual(raised.exception.code, "KEPT_ACCOUNT_UNCHECKED")
        self.assertNotEqual(str(raised.exception), INSTALLER.PARTIAL_ACCOUNT_PASSWORD_MESSAGE)
        self.assertEqual(rerun.creates(), [])
        self.assertEqual(self.metadata()["installHome"]["state"], "creating")

    def test_a_checkpoint_of_another_schema_version_is_refused(self):
        self.interrupt_after_creation()
        for version in (3, 5, None, "4"):
            with self.subTest(version=version):
                record = self.metadata()
                record["schemaVersion"] = version
                (self.provision_dir / "firstboot-provision.json").write_text(json.dumps(record))
                rerun = FakeTarget(self.var)
                with self.assertRaises(RuntimeError) as raised:
                    self.provision(rerun)
                self.assertIn("another installer version", str(raised.exception))
                self.assertEqual(rerun.creates(), [])

    def test_a_resume_needs_the_checkpoint_and_a_verified_home(self):
        self.provision(FakeTarget(self.var))
        (self.provision_dir / "firstboot-provision.json").unlink()
        with self.assertRaises(RuntimeError):
            self.provision(FakeTarget(self.var))
        INSTALLER.write_firstboot_provision(self.provision_dir, PROFILE, {"state": "creating", "staged": STAGED})
        identity = self.var / "lib/systemd/home/meera.identity"
        record = json.loads(identity.read_text())
        record["memberOf"] = ["changed"]
        identity.write_text(json.dumps(record))
        before = self.snapshot()
        rerun = FakeTarget(self.var)
        with self.assertRaises(RuntimeError):
            self.provision(rerun)
        self.assertEqual(rerun.creates(), [])
        self.assertEqual(self.snapshot(), before)

    def test_a_failed_checkpoint_write_creates_nothing(self):
        fake = FakeTarget(self.var)
        with mock.patch.object(INSTALLER, "_write_private", side_effect=OSError("read-only")):
            with self.assertRaises(OSError):
                self.provision(fake)
        self.assertFalse(any(c[0][0] in ("systemd-run", USERCTL) for c in fake.calls))
        self.assertFalse((self.var / "home/meera.homedir").exists())

    def test_every_install_path_uses_the_one_provisioning_helper(self):
        source = pathlib.Path(INSTALLER.__file__).read_text()
        self.assertEqual(source.count("provision_first_person(tmp_mount,"), 3)

    def test_only_root_may_own_the_installer_homed_name(self):
        policy = (ROOT / "mkosi.extra/usr/share/dbus-1/system.d/org.appmage.installer-homed.conf").read_text()
        self.assertIn(f'<allow own="org.freedesktop.home1.{SUFFIX}"/>', policy)
        self.assertIn('<policy user="root">', policy)
        self.assertNotIn('context="default"', policy)


class EnsureHomedSigningKeyTest(unittest.TestCase):
    def setUp(self):
        self.dir = pathlib.Path(tempfile.mkdtemp()) / "keys"
        self.addCleanup(shutil.rmtree, self.dir.parent, ignore_errors=True)

    def ensure(self):
        REAL_RUN([str(ENSURE_KEY), str(self.dir)], check=True, capture_output=True)
        return INSTALLER.target_key_pair_matches(self.dir)

    def test_a_fresh_directory_gets_a_matching_pair(self):
        self.assertTrue(self.ensure())
        self.assertEqual(stat.S_IMODE((self.dir / "local.private").stat().st_mode), 0o600)

    def test_a_public_key_alone_is_replaced_by_a_new_pair(self):
        self.dir.mkdir()
        (self.dir / "local.public").write_text("-----BEGIN PUBLIC KEY-----\nstale\n-----END PUBLIC KEY-----\n")
        self.assertTrue(self.ensure())

    def test_an_unreadable_private_key_is_replaced(self):
        self.dir.mkdir()
        (self.dir / "local.private").write_text("garbage")
        (self.dir / "local.public").write_text("garbage")
        self.assertTrue(self.ensure())

    def test_a_valid_private_key_is_kept_and_a_wrong_public_key_derived_again(self):
        self.assertTrue(self.ensure())
        private = (self.dir / "local.private").read_bytes()
        other = self.dir.parent / "other"
        REAL_RUN([str(ENSURE_KEY), str(other)], check=True)
        shutil.copy(other / "local.public", self.dir / "local.public")
        self.assertFalse(INSTALLER.target_key_pair_matches(self.dir))
        self.assertTrue(self.ensure())
        self.assertEqual((self.dir / "local.private").read_bytes(), private)


class UserctlStdinTest(unittest.TestCase):
    """The create payload goes straight from appmage-userctl's stdin to
    Python's: no shell variable, no here-string temporary file, no argv."""

    SECRET = "SYNTHETIC-SECRET-5f3a"

    def run_userctl(self, action, payload):
        work = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, work, ignore_errors=True)
        bin_dir, tmp_dir, report = work / "bin", work / "tmp", work / "report"
        bin_dir.mkdir(); tmp_dir.mkdir()
        stub = bin_dir / "python3"
        stub.write_text('#!/bin/bash\n'
                        '{ [[ -p /dev/stdin ]] && echo stdin=pipe || echo stdin=other; printf "argv=%s\\n" "$*"; '
                        f'echo bytes=$(wc -c); }} >"{report}"\n')
        stub.chmod(0o755)
        env = {"PATH": f"{bin_dir}:/usr/bin:/bin", "TMPDIR": str(tmp_dir)}
        script = ROOT / "mkosi.extra/usr/lib/appmage/appmage-userctl"
        proc = subprocess.Popen(["bash", str(script), action, "meera"], stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
        out, err = proc.communicate(payload.encode(), timeout=60)
        return proc.returncode, out + err, report.read_text(), list(tmp_dir.iterdir())

    def test_a_large_create_payload_is_piped_through_untouched(self):
        payload = json.dumps({"password": self.SECRET, "padding": "x" * (1024 * 1024)})
        for action in ("create", "provision-storage"):
            with self.subTest(action=action):
                rc, output, report, tmp_files = self.run_userctl(action, payload)
                self.assertEqual(rc, 0)
                self.assertIn("stdin=pipe", report)
                self.assertIn(f"bytes={len(payload.encode())}", report)
                argv_line = next(line for line in report.splitlines() if line.startswith("argv="))
                self.assertNotIn(self.SECRET, argv_line)
                self.assertNotIn(self.SECRET.encode(), output)
                self.assertEqual(tmp_files, [], "no temporary copy of the payload")


class FirstbootAfterInstallTimeHomeTest(unittest.TestCase):
    """The first boot only checks the installer's home, sets up its storage
    and applies the system settings. It never creates an account and never
    holds a password."""

    def setUp(self):
        self.var = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.var, ignore_errors=True)
        self.dir = self.var / "lib/appmage/provisioning"
        self.firstboot = load_firstboot()

    def stage(self, state="created", staged=STAGED):
        INSTALLER.write_firstboot_provision(self.dir, PROFILE, {"state": state, "staged": staged})

    def boot(self, storage_rc=0, fail_step=None, timeout_step=None, uid_owner="meera", child_output=b""):
        commands = []

        def run(args, **kwargs):
            commands.append((list(args), kwargs.get("input")))
            if timeout_step and args[0] == timeout_step:
                raise subprocess.TimeoutExpired(args, 5, output=SENTINEL.encode())
            if args[0] == USERCTL:
                return subprocess.CompletedProcess(args, storage_rc, child_output, child_output)
            rc = 1 if fail_step and args[0] == fail_step else 0
            return subprocess.CompletedProcess(args, rc, child_output, child_output)

        def getpwuid(uid):
            if uid_owner is None:
                raise KeyError(uid)
            return mock.Mock(pw_name=uid_owner)

        with mock.patch.object(self.firstboot.subprocess, "run", side_effect=run), \
                mock.patch.object(self.firstboot.pwd, "getpwuid", side_effect=getpwuid), \
                mock.patch.object(self.firstboot, "remove_initial_session") as no_autologin, \
                self.assertLogs("appmage-firstboot", level="INFO") as logs:
            rc = self.firstboot.main(self.dir)
        return rc, commands, no_autologin, logs.output

    def status(self):
        return json.loads((self.dir / "firstboot-status.json").read_text())

    def test_a_created_home_needs_no_secret_and_nothing_is_created(self):
        self.stage("created")
        rc, commands, no_autologin, _ = self.boot()
        self.assertEqual(rc, 0)
        self.assertFalse(any(c[0][0] in ("systemd-creds", "openssl", "homectl") for c in commands), "nothing to unseal or create")
        userctl = [c for c in commands if c[0][0] == USERCTL]
        self.assertEqual([c[0] for c in userctl], [[USERCTL, "provision-storage", "meera"]])
        self.assertEqual(json.loads(userctl[0][1]), {"staged": STAGED})
        self.assertTrue(any(c[0][0] == "hostnamectl" for c in commands))
        self.assertEqual(list(self.dir.iterdir()), [])
        no_autologin.assert_called_once()

    def test_the_failure_record_is_readable_by_the_login_screen(self):
        # The greeter account reads firstboot-status.json to show the reason.
        self.stage("creating")
        rc, *_ = self.boot()
        self.assertEqual(rc, 1)
        self.assertEqual(stat.S_IMODE((self.dir / "firstboot-status.json").stat().st_mode), 0o644)
        self.assertEqual(set(self.status()), {"state", "code", "at"})

    def test_an_interrupted_install_is_refused_not_recovered(self):
        self.stage("creating")
        rc, commands, *_ = self.boot()
        self.assertEqual((rc, self.status()["code"]), (1, "install-incomplete"))
        self.assertFalse(any(c[0][0] == USERCTL for c in commands))

    def test_a_missing_or_inactive_home_fails_visibly_and_a_retry_completes(self):
        self.stage("created")
        rc, *_ = self.boot(storage_rc=3)
        self.assertEqual((rc, self.status()["code"]), (1, "installed-home-not-found"))
        self.assertTrue((self.dir / "firstboot-provision.json").exists())
        rc, *_ = self.boot()
        self.assertEqual(rc, 0)
        self.assertEqual(list(self.dir.iterdir()), [])

    def test_another_identity_or_metadata_without_an_install_home_is_refused(self):
        self.stage("created", {**STAGED, "uid": 1001})
        rc, commands, *_ = self.boot()
        self.assertEqual((rc, self.status()["code"]), (1, "provision-invalid"))
        self.assertFalse(any(c[0][0] == USERCTL for c in commands))
        for legacy in ({"profile": PROFILE, "password": PASSWORD}, {"profile": PROFILE, "secret": {"kind": "tpm2-credential"}}):
            with self.subTest(legacy=list(legacy)):
                (self.dir / "firstboot-provision.json").write_text(json.dumps(legacy))
                rc, commands, *_ = self.boot()
                self.assertEqual((rc, self.status()["code"]), (1, "provision-version-unsupported"))
                self.assertFalse(any(c[0][0] == USERCTL for c in commands))

    def test_only_schema_version_4_is_accepted(self):
        for version in (3, 5, None, "4"):
            with self.subTest(version=version):
                shutil.rmtree(self.var); self.var.mkdir()
                self.stage("created")
                path = self.dir / "firstboot-provision.json"
                record = json.loads(path.read_text())
                record["schemaVersion"] = version
                path.write_text(json.dumps(record))
                rc, commands, *_ = self.boot()
                self.assertEqual((rc, self.status()["code"]), (1, "provision-version-unsupported"))
                self.assertFalse(any(c[0][0] == USERCTL for c in commands))

    def test_uid_1000_held_by_someone_else_or_nobody_fails(self):
        for owner, code in (("appmage", "uid-taken"), (None, "installed-home-not-found")):
            with self.subTest(owner=owner):
                shutil.rmtree(self.var); self.var.mkdir()
                self.stage("created")
                rc, commands, *_ = self.boot(uid_owner=owner)
                self.assertEqual((rc, self.status()["code"]), (1, code))
                self.assertFalse(any(c[0][0] == USERCTL for c in commands))

    def test_every_post_create_command_exit_is_checked(self):
        for tool, code in (("loginctl", "linger-failed"), ("hostnamectl", "hostname-failed"),
                           ("localectl", "locale-failed"), ("timedatectl", "timezone-failed")):
            with self.subTest(tool=tool):
                shutil.rmtree(self.var); self.var.mkdir()
                self.stage("created")
                rc, *_ = self.boot(fail_step=tool)
                self.assertEqual((rc, self.status()["code"]), (1, code))

    def test_invalid_json_and_timeouts_have_fixed_codes_and_no_child_output(self):
        self.dir.mkdir(parents=True)
        (self.dir / "firstboot-provision.json").write_text("{not json " + SENTINEL)
        rc, _c, no_autologin, logs = self.boot()
        self.assertEqual((rc, self.status()["code"]), (1, "provision-invalid"))
        no_autologin.assert_called_once()
        self.assertFalse(any(SENTINEL in line for line in logs))
        shutil.rmtree(self.var); self.var.mkdir()
        self.stage("created")
        rc, _c, _n, logs = self.boot(timeout_step=USERCTL, child_output=SENTINEL.encode())
        self.assertEqual((rc, self.status()["code"]), (1, "storage-timeout"))
        self.assertFalse(any(SENTINEL in line for line in logs))

    def test_no_provision_file_is_a_no_op(self):
        with mock.patch.object(self.firstboot.subprocess, "run") as run:
            self.assertEqual(self.firstboot.main(self.dir), 0)
        run.assert_not_called()

    def test_the_first_boot_script_holds_no_password_path(self):
        script = (ROOT / "mkosi.extra/usr/lib/appmage/appmage-firstboot").read_text()
        for gone in ("password", "systemd-creds", "unseal", "openssl", '"create"', "firstboot-create.json"):
            self.assertNotIn(gone, script)


class FirstbootUnitAndAutologinTest(unittest.TestCase):
    def test_the_unit_does_not_mask_failure_or_wait_for_a_tpm(self):
        unit = (ROOT / "mkosi.extra/usr/lib/systemd/system/appmage-firstboot.service").read_text()
        self.assertIn("ConditionPathExists=/var/lib/appmage/provisioning/firstboot-provision.json", unit)
        self.assertNotIn("SuccessExitStatus", unit)
        self.assertNotIn("SetCredential", unit)
        self.assertNotIn("tpm2.target", unit)

    def test_the_live_session_refuses_on_an_installed_or_pending_system(self):
        script = (ROOT / "mkosi.extra/usr/local/bin/appmage-live-session").read_text()
        gate = script[script.index("for _ in {1..5}"):script.index("done", script.index("for _ in {1..5}"))]
        self.assertIn("installed.json", gate)
        self.assertIn("firstboot-provision.json", gate)
        self.assertIn("exit 0", gate)

    def test_the_provisioning_directory_is_not_a_backup_source(self):
        backup = (ROOT / "mkosi.extra/usr/lib/appmage/appmage_storage_server/backup.py").read_text()
        fixed = backup[backup.index("fixed={"):backup.index("}", backup.index("fixed={"))]
        self.assertNotIn("/var/lib/appmage/provisioning", backup)
        self.assertNotIn('"/var/lib/appmage"', fixed)


class LiveAndInstallerDefaultUserUntouchedTest(InstallTimeHomeBase):
    """The live boot's own account and the installer's session are exactly as
    before: the live "appmage" account (sysusers uid 999), its autologin and
    its default homed user path never go through the target machinery, and
    creating the first person on the target never talks to the live homed or
    writes the live system's /home or key directory."""

    def test_the_live_account_definition_is_unchanged(self):
        sysusers = (ROOT / "mkosi.extra/usr/lib/sysusers.d/appmage-live.conf").read_text()
        self.assertIn('u appmage 999 "AppMageOS Live User" /home/appmage /bin/bash', sysusers)
        default_user = (ROOT / "mkosi.extra/usr/lib/appmage/ensure-default-homed-user").read_text()
        self.assertIn("appmage-userctl create", default_user)
        self.assertNotIn("APPMAGE_HOME_TARGET_VAR", default_user)
        self.assertNotIn("SYSTEMD_HOME_DEBUG_SUFFIX", default_user)
        self.assertIn('"storage":"directory"', default_user, "the live/default account keeps homed's directory home")

    def test_the_default_user_path_uses_the_live_homed_with_a_directory_home(self):
        users = INSTALLER_USERS()
        seen = {}

        def fake_create(self, username, payload, **kwargs):
            seen.update(target=self.target_var, payload=payload, env=dict(users.os.environ))
            return {}

        with mock.patch.dict(users.os.environ, {}, clear=True), \
                mock.patch.object(users.UserOperations, "create", fake_create):
            rc = users.cli_create("appmage", json.dumps({"password": "pw", "realName": "AppMage User", "uid": 1000,
                                                         "storage": "directory"}))
        self.assertEqual(rc, 0)
        self.assertIsNone(seen["target"])
        self.assertNotIn("SYSTEMD_HOME_DEBUG_SUFFIX", seen["env"])
        self.assertEqual(users.UserOperations.storage_for(seen["payload"]), "directory")

    def test_creating_the_first_person_never_touches_the_live_system(self):
        fake = FakeTarget(self.var)
        self.provision(fake)
        for args, _stdin, env in fake.calls:
            self.assertNotEqual(args[0], "homectl", "never the live homed directly")
            if args[0] == USERCTL:
                self.assertEqual(env["SYSTEMD_HOME_DEBUG_SUFFIX"], SUFFIX)
                self.assertEqual(env["APPMAGE_HOME_TARGET_VAR"], str(self.var))
            if args[0] == INSTALLER.ENSURE_HOMED_KEY:
                self.assertEqual(args[1], str(self.var / "lib/systemd/home"))
            for arg in args:
                self.assertFalse(arg.startswith("/home/") or arg.startswith("/var/lib/systemd/home"), arg)
        command = INSTALLER.installer_homed_command(self.var, "u")
        for arg in command:
            if arg.startswith("--property=BindPaths="):
                source = arg.split("=", 2)[2].split(":")[0]
                self.assertTrue(source.startswith(str(self.var)), source)


def INSTALLER_USERS():
    import sys
    import types
    sys.modules.setdefault("dbus", types.SimpleNamespace(exceptions=types.SimpleNamespace(DBusException=type("E", (Exception,), {}))))
    modules = str(ROOT / "mkosi.extra/usr/lib/appmage")
    if modules not in sys.path:
        sys.path.insert(0, modules)
    return importlib.import_module("appmage_dbus_server.users")



class HostNamespaceVarTest(unittest.TestCase):
    """The installer homed is a transient unit: PID 1 builds its BindPaths= from its own
    mount namespace, so the target /var is mounted again there (test VM e2e, 2026-12-17)."""

    def run_with(self, findmnt_out, mount_rc=0):
        calls = []
        scratch = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, scratch, ignore_errors=True)

        def run(args, **kwargs):
            calls.append([str(a) for a in args])
            if args[0] == "findmnt":
                return subprocess.CompletedProcess(args, 0 if findmnt_out else 1, findmnt_out, "")
            if args[:4] == ["nsenter", "--target=1", "--mount", "--"] and args[4] == "mount":
                return subprocess.CompletedProcess(args, mount_rc, b"", b"mount: denied")
            return subprocess.CompletedProcess(args, 0, b"", b"")
        real_mkdtemp = tempfile.mkdtemp
        with mock.patch.object(INSTALLER.subprocess, "run", side_effect=run), \
                mock.patch.object(INSTALLER.tempfile, "mkdtemp",
                                  side_effect=lambda prefix, dir: real_mkdtemp(prefix=prefix, dir=scratch)), \
                mock.patch.object(INSTALLER, "LOG"):
            with INSTALLER._real_var_in_host_namespace("/run/appmage/var-mount.x") as host:
                seen = pathlib.Path(host)
                self.assertTrue(seen.is_dir())
                self.assertEqual(stat.S_IMODE(seen.stat().st_mode), 0o700)
        self.assertFalse(seen.exists(), "the host-namespace directory is removed")
        return calls, seen

    def test_mounts_the_same_device_in_pid1_namespace_and_unmounts(self):
        calls, host = self.run_with("/dev/mapper/var btrfs /\n")
        self.assertEqual(calls[1], ["nsenter", "--target=1", "--mount", "--", "mount", "-t", "btrfs", "-o", "nodev,nosuid",
                                    "/dev/mapper/var", str(host)])
        self.assertEqual(calls[-1], ["nsenter", "--target=1", "--mount", "--", "umount", str(host)])

    def test_keeps_the_subvolume(self):
        calls, _host = self.run_with("/dev/vda4 btrfs /@var\n")
        self.assertIn("nodev,nosuid,subvol=/@var", calls[1])

    def test_a_mount_listed_twice_uses_the_one_on_top(self):
        # The portable drive's live-var-backing shows twice in the daemon's namespace
        # (test VM e2e, 2026-12-17): two lines used to fail as "could not be found".
        calls, host = self.run_with("/dev/sda4 btrfs /\n/dev/sda4 btrfs /\n")
        self.assertEqual(calls[1], ["nsenter", "--target=1", "--mount", "--", "mount", "-t", "btrfs", "-o", "nodev,nosuid",
                                    "/dev/sda4", str(host)])

    def test_unknown_source_or_failed_mount_is_an_install_error(self):
        with self.assertRaises(INSTALLER.InstallerError):
            self.run_with("")
        with self.assertRaises(INSTALLER.InstallerError):
            self.run_with("/dev/vda4 btrfs /\n", mount_rc=32)


class StopUnloadedHomedTest(unittest.TestCase):
    def test_a_collected_unit_counts_as_stopped(self):
        # --collect unloads a unit that failed to start; stopping it then fails, but it is gone.
        def run(args, **kwargs):
            if args[:2] == ["systemctl", "stop"]:
                return subprocess.CompletedProcess(args, 5, b"", b"Unit not loaded.")
            if args[:2] == ["systemctl", "show"]:
                return subprocess.CompletedProcess(args, 0, "not-found\n", "")
            return subprocess.CompletedProcess(args, 3, "inactive\n", "")
        with mock.patch.object(INSTALLER.subprocess, "run", side_effect=run):
            INSTALLER._stop_unit("appmage-installer-homed-x")

    def test_a_failed_stop_of_a_live_unit_still_raises(self):
        def run(args, **kwargs):
            if args[:2] == ["systemctl", "stop"]:
                return subprocess.CompletedProcess(args, 1, b"", b"")
            if args[:2] == ["systemctl", "is-active"]:
                return subprocess.CompletedProcess(args, 0, "active\n", "")
            return subprocess.CompletedProcess(args, 0, "loaded\n", "")
        with mock.patch.object(INSTALLER.subprocess, "run", side_effect=run), \
                self.assertRaises(INSTALLER.FirstHomeCleanupError):
            INSTALLER._stop_unit("appmage-installer-homed-x")

if __name__ == "__main__":
    unittest.main()
