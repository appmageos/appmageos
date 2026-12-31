"""Whole-var encryption on TPM2 machines, installer and early-boot half.

Spec: project/docs/architecture/specs/disk-encryption-and-home-storage.md
(§5.1 TPM check, §5.2 the var container, §5.3 PCR policy, §5.4 initrd unlock,
§5.8 stored key and re-seal, §5.9 sandbox and secrets, §8 wording).

Every check here runs on the host with fakes: no TPM, LUKS or disk is touched.
The VM cases (silent TPM unlock, recovery prompt after a TPM reset, a live boot
that can't unlock, a no-TPM install left unencrypted) are
scripts/test-disk-encryption-e2e.sh (`just test-disk-encryption-e2e`).
"""
import importlib
import importlib.machinery
import importlib.util
import json
import os
import pathlib
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[1]
LIB = ROOT / "mkosi.extra/usr/lib/appmage"
sys.path.insert(0, str(LIB))
import appmage_disk_protection as disk  # noqa: E402
from appmage_dbus_server import recovery_key  # noqa: E402
from tests.root1.disk_fakes import FakeLuks, sealed_blob  # noqa: E402

INITRD = ROOT / "mkosi.initrd.include/mkosi.extra/usr/lib"
UNLOCK_SCRIPT = INITRD / "appmage/appmage-initrd-var-unlock"
ETC_SETUP = INITRD / "appmage/appmage-initrd-etc-setup"
UNLOCK_UNIT = INITRD / "systemd/system/appmage-initrd-var-unlock.service"
STRINGS = INITRD / "appmage/var-unlock-strings.tsv"
UKIFY_WRAPPER = ROOT / "scripts/mkosi-tools/ukify"
RESEAL_TOOL = LIB / "appmage-disk-protection"
INSTALLERD_UNIT = ROOT / "mkosi.extra/usr/lib/systemd/system/appmage-installerd.service"
FIRSTBOOT_UNIT = ROOT / "mkosi.extra/usr/lib/systemd/system/appmage-disk-protection-firstboot.service"


def load_script(path, name):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    spec = importlib.util.spec_from_loader(name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


def done(stdout="", returncode=0, stderr=""):
    return subprocess.CompletedProcess([], returncode, stdout, stderr)


class TpmCheck(unittest.TestCase):
    """§5.1: the choice is offered only when everything works now."""

    def setUp(self):
        self.scratch = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.scratch, ignore_errors=True)
        self.key = self.scratch / "unlock.pem"
        self.key.write_text("-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n")

    def status(self, analyze_rc=0, analyze_out="yes\n", seal_ok=True, key=True):
        def run(args, **kwargs):
            if args[:2] == ["systemd-analyze", "has-tpm2"]:
                return done(analyze_out, analyze_rc)
            if args[:2] == ["systemd-creds", "encrypt"]:
                pathlib.Path(args[-1]).write_bytes(b"sealed")
                return done(b"", 0 if seal_ok else 1)
            if args[:2] == ["systemd-creds", "decrypt"]:
                return done(b"appmage-tpm-check" if seal_ok else b"", 0 if seal_ok else 1)
            raise AssertionError(args)
        with mock.patch.object(disk, "PCR_PUBLIC_KEY_PATHS", (self.key if key else self.scratch / "none",)), \
                mock.patch.object(disk, "LOG"):
            return disk.tpm2_status(run, scratch_root=self.scratch / "run")

    def test_a_working_tpm_is_available(self):
        self.assertEqual(self.status(), {"available": True, "reason": None})

    def test_no_tpm_partial_tpm_or_a_failing_seal_is_not(self):
        self.assertEqual(self.status(analyze_rc=1, analyze_out="no\n"), {"available": False, "reason": "no-tpm"})
        self.assertEqual(self.status(analyze_rc=1, analyze_out="partial\n"), {"available": False, "reason": "tpm-not-working"})
        # A firmware TPM whose driver did not load is a broken TPM ...
        self.assertEqual(self.status(analyze_rc=2, analyze_out="partial\n+firmware\n-driver\n-system\n+subsystem\n+libraries\n"),
                         {"available": False, "reason": "tpm-not-working"})
        # ... but our image always has the libraries and the kernel subsystem, so a machine with
        # no TPM at all says "partial" too (systemd 262 on a VM without a TPM, 2026-12-17).
        self.assertEqual(self.status(analyze_rc=3, analyze_out="partial\n-firmware\n-driver\n+system\n+subsystem\n+libraries\n  +libtss2-esys.so.0\n"),
                         {"available": False, "reason": "no-tpm"})
        self.assertEqual(self.status(seal_ok=False), {"available": False, "reason": "tpm-not-working"})

    def test_an_image_without_the_unlock_key_is_not_offered_encryption(self):
        self.assertEqual(self.status(key=False), {"available": False, "reason": "tpm-not-working"})

    def test_the_seal_test_leaves_nothing_behind(self):
        self.assertEqual(self.status(), {"available": True, "reason": None})
        self.assertEqual(list((self.scratch / "run").iterdir()), [])

    def test_the_var_binds_to_the_unlock_key_never_the_stubs_all_phase_key(self):
        # §5.3: /.extra and /run/systemd/tpm2-pcr-public-key.pem are the .pcrpkey (signed for
        # every phase). Binding to it would let a booted live system unseal the var.
        self.assertEqual(disk.PCR_PUBLIC_KEY_PATHS, (pathlib.Path("/usr/lib/appmage/tpm2-pcr-unlock-public-key.pem"),))


class PlanEncryption(unittest.TestCase):
    def test_every_plan_kind(self):
        tpm = {"available": True, "reason": None}
        self.assertEqual(disk.plan_encryption(tpm, operation="erase-install"), {"available": True, "enabled": True, "reason": None})
        self.assertEqual(disk.plan_encryption(tpm, operation="coexist-install", requested=False),
                         {"available": True, "enabled": False, "reason": "declined"})
        self.assertEqual(disk.plan_encryption({"available": False, "reason": "no-tpm"}, operation="erase-install"),
                         {"available": False, "enabled": False, "reason": "no-tpm"})
        # Without a TPM an opt-in request changes nothing: never a half-protected drive.
        self.assertFalse(disk.plan_encryption({"available": False, "reason": "tpm-not-working"},
                                              operation="reinstall-reset", requested=True)["enabled"])
        self.assertEqual(disk.plan_encryption(tpm, operation="persist-live-media"), {"available": False, "enabled": False, "reason": "portable"})
        self.assertEqual(disk.plan_encryption({}, operation="reinstall-retain", kept_encrypted=True),
                         {"available": False, "enabled": True, "reason": "kept"})


class VarContainer(unittest.TestCase):
    """§5.2: the repart definition, the command, and the tokens."""

    def test_the_definition(self):
        text = disk.repart_definition("0fc63daf-8483-4772-8e79-3d69d8477de4", 20 * 1024 ** 3 + 5)
        self.assertEqual(text.splitlines(), [
            "[Partition]", "Type=var", "Label=var", "UUID=0fc63daf-8483-4772-8e79-3d69d8477de4", "Format=btrfs",
            "Encrypt=key-file+tpm2", "CopyFiles=/:/", f"SizeMinBytes={20 * 1024 ** 3}", f"SizeMaxBytes={20 * 1024 ** 3}"])
        self.assertNotIn("SizeMaxBytes", disk.repart_definition())
        with self.assertRaises(disk.DiskProtectionError):
            disk.repart_definition("x\nCopyFiles=/etc:/")

    def test_a_small_derivation_only_for_a_key_this_computer_made(self):
        self.assertNotIn("EncryptKDF", disk.repart_definition())
        self.assertIn("EncryptKDF=minimal", disk.repart_definition(generated=True).splitlines())
        self.assertFalse(any("pbkdf" in arg for arg in disk.format_command("/dev/vdb5", "/k")))
        self.assertIn(" --pbkdf pbkdf2 ", " ".join(disk.format_command("/dev/vdb5", "/k", generated=True)))
        for unsure in (None, 1, "yes", "false"):   # only a plain True, everything else keeps cryptsetup's default
            self.assertEqual(disk.derivation_arguments(unsure), [])
            self.assertNotIn("EncryptKDF", disk.repart_definition(generated=unsure))

    def test_the_origin_is_claimed_in_one_place_and_every_new_slot_asks_for_it(self):
        """Nobody else makes a GeneratedKey, writes the small derivation, or makes a slot without the rule."""
        claims, slots = [], []
        for path in sorted((ROOT / "mkosi.extra/usr").rglob("*")):
            if path.is_symlink() or not path.is_file() or path.suffix == ".pyc":
                continue
            text = path.read_bytes().decode(errors="replace")
            name = path.name
            claims += [name] * (len(re.findall(r"GeneratedKey\(", text)) + len(re.findall(r"EncryptKDF=|--pbkdf\b(?!-)", text)))
            for match in re.finditer(r'"(?:luksFormat|luksAddKey|luksChangeKey|luksConvertKey)"', text):
                slots.append((name, "derivation_arguments(" in text[match.start():match.start() + 260]))
        self.assertEqual(sorted(claims), ["appmage_disk_protection.py"] * 2 + ["recovery_key.py"] * 2)
        self.assertEqual(sorted(slots), [("appmage_disk_protection.py", True), ("disk_protection.py", True)])

    @unittest.skipUnless(shutil.which("cryptsetup"), "needs cryptsetup")
    def test_cryptsetup_itself_keeps_argon2id_for_a_passphrase_and_opens_both_kinds_of_slot(self):
        """With the real program on a file: a person's own passphrase gets argon2id, a key made here the small
        derivation, and the older slot still opens."""
        folder = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, folder, ignore_errors=True)
        container, person, made = folder / "var", folder / "person", folder / "made"
        with container.open("wb") as file:
            file.truncate(40 * 1024 ** 2)
        person.write_text("a passphrase somebody thought up")
        key = recovery_key.make()
        made.write_text(key)

        def tool(args):
            done_ = subprocess.run(args, capture_output=True, text=True, timeout=300, check=False)
            self.assertEqual(done_.returncode, 0, done_.stderr)
            return done_.stdout

        def kinds():
            slots = json.loads(tool(["cryptsetup", "luksDump", "--dump-json-metadata", str(container)]))["keyslots"]
            return {slot: (value["kdf"]["type"], value["kdf"].get("iterations")) for slot, value in slots.items()}
        tool(disk.format_command(container, person, generated=recovery_key.is_generated(person.read_text())))
        self.assertEqual(kinds()["0"][0], "argon2id")
        tool(["cryptsetup", "luksAddKey", "--batch-mode", *disk.derivation_arguments(recovery_key.is_generated(key)),
              f"--key-file={person}", f"--new-keyfile={made}", str(container)])
        self.assertEqual((kinds()["0"][0], kinds()["1"]), ("argon2id", ("pbkdf2", 1000)))
        for file, slot in ((person, "0"), (made, "1")):
            tool(["cryptsetup", "open", "--test-passphrase", "--key-slot", slot, "--key-file", str(file), str(container)])
        tool(disk.format_command(container, made, generated=recovery_key.is_generated(key)))
        self.assertEqual(kinds(), {"0": ("pbkdf2", 1000)})

    def test_the_command_binds_signed_pcr11_and_literal_12_never_7_and_holds_no_key(self):
        # PCR 7 is never bound (0.3): turning Secure Boot on or off, or
        # enrolling keys, never asks for the recovery key.
        key = recovery_key.make()
        args = disk.repart_command("/run/appmage/d", "/run/appmage/src", "/run/appmage/k/key", "/dev/vdb", "/usr/lib/appmage/p.pem")
        self.assertIn("--tpm2-pcrs=12", args)
        enroll = disk.enroll_command("/dev/vdb5", "/k", "/p.pem")
        self.assertIn("--tpm2-pcrs=12", enroll)
        self.assertFalse(any(a.startswith("--wipe-slot") for a in enroll))
        self.assertIn("--tpm2-public-key-pcrs=11", args)
        self.assertIn("--tpm2-public-key=/usr/lib/appmage/p.pem", args)
        self.assertIn("--key-file=/run/appmage/k/key", args)
        self.assertEqual(args[-1], "/dev/vdb")
        self.assertFalse(any(key in a for a in args))

    def test_the_recovery_token_names_the_one_unnamed_slot(self):
        metadata = {"keyslots": {"0": {}, "1": {}}, "tokens": {"0": {"type": "systemd-tpm2", "keyslots": ["1"]}}}
        self.assertEqual(disk.key_file_slot(metadata), "0")
        self.assertEqual(disk.recovery_token("0"), {"type": "systemd-recovery", "keyslots": ["0"]})
        with self.assertRaises(disk.DiskProtectionError):
            disk.key_file_slot({"keyslots": {"0": {}, "1": {}}, "tokens": {}})

    def test_finish_tokens_imports_json_on_stdin_and_refuses_a_missing_tpm_slot(self):
        calls = []
        metadata = {"keyslots": {"0": {}, "1": {}}, "tokens": {"0": {"type": "systemd-tpm2", "keyslots": ["1"]}}}

        def run(args, **kwargs):
            calls.append((args, kwargs.get("input")))
            return done(json.dumps(metadata)) if args[1] == "luksDump" else done()
        self.assertEqual(disk.finish_tokens("/dev/vdb5", "ta_IN.UTF-8", run), "0")
        imports = [json.loads(stdin) for args, stdin in calls if args[1:3] == ["token", "import"]]
        self.assertEqual(imports, [{"type": "systemd-recovery", "keyslots": ["0"]},
                                   {"type": "appmage-locale", "keyslots": [], "language": "ta"}])
        with mock.patch.object(disk, "LOG"), self.assertRaises(disk.DiskProtectionError):
            disk.finish_tokens("/dev/vdb5", None, lambda args, **k: done(json.dumps({"keyslots": {"0": {}}, "tokens": {}})))

    def test_the_language_tag_is_only_ever_a_short_code(self):
        self.assertEqual(disk.language_tag("es_ES.UTF-8"), "es")
        self.assertIsNone(disk.language_tag("../../etc"))
        self.assertIsNone(disk.locale_token(None))

    def test_the_key_file_is_exact_private_and_removed(self):
        scratch = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, scratch, ignore_errors=True)
        key = recovery_key.make()
        with self.assertRaises(RuntimeError):
            with disk.secret_file(key.encode(), scratch_root=scratch) as path:
                self.assertEqual(path.read_bytes(), key.encode(), "exact bytes, no newline")
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
                self.assertEqual(stat.S_IMODE(path.parent.stat().st_mode), 0o700)
                raise RuntimeError("a failed step")
        self.assertEqual(list(scratch.iterdir()), [], "removed even when the step failed")

    def test_the_typed_passphrase_is_the_key_file_bytes(self):
        # §5.2 "Verify first": the dashed lowercase form people type is what the slot holds.
        key = recovery_key.make()
        self.assertEqual(recovery_key.normalize(key.upper().replace("-", " ")), key)
        self.assertNotIn("\n", key)

    def test_redaction_and_failure_logs_never_hold_a_key(self):
        key = recovery_key.make()
        self.assertNotIn(key, disk.redact(f"bad passphrase {key}"))
        with self.assertLogs("appmage-disk-protection", level="ERROR") as logs:
            disk.log_failure("repart", returncode=1, stderr=f"echo {key}")
            disk.log_failure("mount", PermissionError(13, "denied"))
        self.assertFalse(any(key in line for line in logs.output))
        self.assertIn("PermissionError errno=13", logs.output[1])


class CopyView(unittest.TestCase):
    def test_the_new_var_is_open_whatever_the_installers_umask_is(self):
        """systemd-repart gives the new partition's root the mode of its source, here the overlay's top folder."""
        from tests.test_install_time_home import INSTALLER
        self.assertIn("UMask=0077", INSTALLERD_UNIT.read_text())
        root = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root, ignore_errors=True)
        source = root / "source"
        source.mkdir()
        (source / "run").symlink_to("../run")
        modes = {}

        def mount(command, **_):
            if command[0] == "mount":
                mask = pathlib.Path(command[5].split("lowerdir=")[1].split(":")[0])
                modes.update({folder.name: stat.S_IMODE(folder.stat().st_mode) for folder in (mask, pathlib.Path(command[6]))})
            return subprocess.CompletedProcess(command, 0)

        self.addCleanup(os.umask, os.umask(0o077))
        with mock.patch.object(INSTALLER.disk_protection, "SCRATCH_ROOT", root / "scratch"), \
                mock.patch.object(INSTALLER.os, "mknod"), mock.patch.object(INSTALLER.subprocess, "run", side_effect=mount):
            with INSTALLER.repart_copy_view(source):
                pass
        self.assertEqual({"mask": 0o755, "view": 0o755}, modes)


class StoredKeyAndState(unittest.TestCase):
    """§5.8: the root-only copy and state.json, on the encrypted volume."""

    def setUp(self):
        self.var = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.var, ignore_errors=True)

    def test_the_key_copy_is_0600_in_a_0700_directory_with_no_newline(self):
        key = recovery_key.make()
        disk.store_recovery_key(self.var, key)
        path = self.var / "lib/appmage/security/disk/recovery-key"
        self.assertEqual(path.read_bytes(), key.encode())
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(path.parent.stat().st_mode), 0o700)
        self.assertEqual([p.name for p in path.parent.iterdir()], ["recovery-key"], "no temp file left")

    def test_state(self):
        disk.write_state(self.var, disk.installed_state(True, now=5))
        self.assertEqual(disk.read_state(self.var), {"schemaVersion": 1, "encrypted": True, "tpmBinding": "signed-pcr11+pcr12",
                                                     "enrolledAt": 5, "firstBootResealDone": False})
        # Secure Boot at install is recorded for diagnostics only; the binding is the same either way.
        for secure_boot in (True, False):
            state = disk.installed_state(True, now=5, secure_boot=secure_boot)
            self.assertEqual((state["secureBoot"], state["tpmBinding"]), (secure_boot, "signed-pcr11+pcr12"))
        disk.write_state(self.var, disk.installed_state(False, "declined"))
        self.assertEqual(disk.read_state(self.var), {"schemaVersion": 1, "encrypted": False, "reason": "declined"})


class SecureBoot(unittest.TestCase):
    """Read from efivarfs; gates nothing."""

    def efivars(self, secure_boot=None, setup_mode=None):
        root = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root, ignore_errors=True)
        for name, value in (("SecureBoot", secure_boot), ("SetupMode", setup_mode)):
            if value is not None:
                (root / f"{name}-{disk.EFI_GLOBAL_GUID}").write_bytes(b"\x06\x00\x00\x00" + bytes([value]))
        return root

    def test_on_off_setup_mode_and_no_efi(self):
        self.assertIs(disk.secure_boot_enabled(self.efivars(1, 0)), True)
        self.assertIs(disk.secure_boot_enabled(self.efivars(0, 0)), False)
        self.assertIs(disk.secure_boot_enabled(self.efivars(1, 1)), False)
        self.assertIsNone(disk.secure_boot_enabled(self.efivars()))

    def test_secure_boot_off_still_gets_encryption(self):
        self.assertEqual(disk.plan_encryption({"available": True, "reason": None}, operation="erase-install"),
                         {"available": True, "enabled": True, "reason": None})


class Reseal(unittest.TestCase):
    """§5.8 with the §5.3 phase restriction: the initrd's own result decides."""

    def setUp(self):
        self.var = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.var, ignore_errors=True)
        self.key = recovery_key.make()
        disk.store_recovery_key(self.var, self.key)
        self.pub = self.var / "unlock.pem"
        self.pub.write_text("pub")
        self.tool = load_script(RESEAL_TOOL, "appmage_disk_protection_tool")
        self.unlock = self.var / "var-unlock.json"
        self.chip, self.table = self.var / "tpmrm0", self.var / "TPM2"
        self.chip.write_text("")
        self.table.write_text("")
        self.efivars = self.var / "efivars"
        self.efivars.mkdir()
        (self.efivars / f"StubDevicePartUUID-{disk.LOADER_GUID}").write_bytes(
            b"\6\0\0\0" + "0f1e2d3c-1111-2222-3333-444455556666\0".encode("utf-16-le"))

    def boot(self, method, state, luks=None):
        disk.write_state(self.var, state)
        if method:
            self.unlock.write_text(json.dumps({"method": method}))
        self.luks = luks or getattr(self, "luks", None) or FakeLuks(key=self.key)
        self.luks.calls.clear()

        def run(args, **kwargs):
            answer = self.luks(args, **{k: v for k, v in kwargs.items() if k in ("input",)})
            return done("  type:    LUKS2\n  device:  /dev/nvme0n1p5\n") if args[:2] == ["cryptsetup", "status"] else answer
        with mock.patch.object(disk, "VAR_UNLOCK_RESULT", self.unlock), \
                mock.patch.object(disk, "PCR_PUBLIC_KEY_PATHS", (self.pub,)), \
                mock.patch.object(disk, "EFIVARS", self.efivars), \
                mock.patch.object(disk, "TPM_DEVICE", self.chip), mock.patch.object(disk, "ACPI_TPM2", self.table), \
                mock.patch.object(disk, "SCRATCH_ROOT", self.var / "run"), \
                mock.patch.object(disk, "LOG"), mock.patch.object(self.tool, "LOG"):
            rc = self.tool.boot(str(self.var), run, now=7, lock_dir=self.var / "lock")
        return rc, [args for args, _ in self.luks.calls], disk.read_state(self.var)

    def sealed(self):
        return [t["sealed"] for t in self.luks.tokens.values() if t["type"] == "systemd-tpm2"]

    def opens_by_itself(self):
        """Would the next start with a healthy chip open the drive without the key?"""
        return any(name in self.luks.tpm_knows for name in self.sealed())

    def enrolls(self, calls):
        return [c for c in calls if c[0] == "systemd-cryptenroll"]

    def test_a_tpm_unlock_on_first_boot_needs_no_reseal(self):
        rc, calls, state = self.boot("tpm2", disk.installed_state(True, now=1))
        self.assertEqual((rc, self.enrolls(calls)), (0, []))
        self.assertTrue(state["firstBootResealDone"])
        # An install made before this record existed gets it at its next start.
        self.assertEqual([p.read_bytes() for p in self.efivars.glob(f"{disk.ENCRYPTED_INSTALL_VARIABLE}-*")], [b"\7\0\0\0en"])

    INSTALLED = {**disk.installed_state(True, now=1), "firstBootResealDone": True}

    def test_a_recovery_boot_after_a_cleared_tpm_reseals_with_the_stored_key_file(self):
        # Same PCRs, key and policy hash, but the slot is sealed to a key the TPM no longer has (2026-12-17):
        # cryptenroll keeps such a slot ("already enrolled, executing no operation"), so it is wiped by number.
        luks = FakeLuks(key=self.key)
        luks.tpm_knows.clear()
        rc, calls, state = self.boot("recovery", self.INSTALLED, luks)
        first, wipe, enroll = self.enrolls(calls)
        self.assertEqual(first, enroll)
        self.assertEqual(wipe, ["systemd-cryptenroll", "--wipe-slot=1", "/dev/nvme0n1p5"])
        self.assertIn(f"--unlock-key-file={self.var}/lib/appmage/security/disk/recovery-key", enroll)
        self.assertIn("--tpm2-pcrs=12", enroll)
        self.assertIn(f"--tpm2-public-key={self.pub}", enroll)
        self.assertIn("--tpm2-public-key-pcrs=11", enroll)
        self.assertEqual(enroll[-1], "/dev/nvme0n1p5")
        self.assertFalse(any(self.key in a for c in calls for a in c))
        self.assertEqual((rc, state["resealNotice"], state["lastRecoveryBootAt"]), (0, "done", 7))
        self.assertEqual((self.sealed(), self.luks.slots["0"]), (["reseal-1"], self.key))

    def test_a_start_with_a_silent_chip_keeps_the_automatic_unlock(self):
        # 2026-12-25: one start in which the chip was too slow for the kernel; the old slot was wiped before the
        # new one failed, and the next start, with a healthy chip, asked for the key again.
        for title, device, chip in (("no device", False, "silent"), ("the device answers with errors", True, "silent")):
            with self.subTest(title):
                luks = FakeLuks(key=self.key)
                luks.chip = chip
                self.chip.write_text("") if device else self.chip.unlink()
                for _start in range(3):
                    rc, _calls, state = self.boot("recovery", self.INSTALLED, luks)
                    self.assertEqual((rc, state["resealNotice"], self.sealed()), (1, "chip", ["install"]))
                    self.assertEqual(sorted(luks.slots), ["0", "1"])
                self.chip.write_text("")
                luks.chip = "works"
                self.assertTrue(self.opens_by_itself())
                rc, calls, state = self.boot("tpm2", disk.read_state(self.var), luks)
                self.assertEqual((rc, self.enrolls(calls)), (0, []))
                self.assertNotIn("resealNotice", state)

    def test_a_good_entry_is_left_as_it_is(self):
        # The key was typed, but the slot is this TPM's own and has the policy a new one would have.
        rc, _calls, state = self.boot("recovery", self.INSTALLED)
        self.assertEqual((rc, state["resealNotice"], self.sealed()), (0, "done", ["install"]))

    def test_a_changed_policy_gets_the_new_entry_before_the_old_one_goes(self):
        luks = FakeLuks(key=self.key)
        luks.tokens["1"]["binding"] = ("--tpm2-pcrs=12 with another value",)
        _rc, calls, _state = self.boot("recovery", self.INSTALLED, luks)
        enroll, wipe = self.enrolls(calls)
        self.assertIn("--tpm2-device=auto", enroll)
        self.assertEqual(wipe[1], "--wipe-slot=1")
        self.assertEqual(self.sealed(), ["reseal-1"])

    def test_a_drive_that_lost_its_entry_gets_it_back_at_the_next_start(self):
        # What 0.3.x left behind after a start with a silent chip: only the recovery key.
        luks = FakeLuks(key=self.key)
        del luks.tokens["1"], luks.slots["1"]
        rc, _calls, state = self.boot("recovery", {**self.INSTALLED, "resealNotice": "failed"}, luks)
        self.assertEqual((rc, state["resealNotice"], self.sealed()), (0, "done", ["reseal-1"]))
        rc, calls, _state = self.boot("tpm2", state, luks)
        self.assertEqual((rc, self.enrolls(calls), self.sealed()), (0, [], ["reseal-1"]))

    def test_a_cut_at_any_moment_never_leaves_fewer_ways_in_and_the_next_start_tidies_up(self):
        def another_policy(luks):
            luks.tokens["1"]["binding"] = ("another",)

        def cleared(luks):
            luks.tpm_knows.clear()

        class Cut(BaseException):
            pass
        for title, prepare in (("another policy", another_policy), ("a cleared TPM", cleared), ("nothing wrong", lambda luks: None)):
            for step in range(40):
                for halfway in (False, True):
                    with self.subTest(title, step=step, halfway=halfway):
                        luks, count = FakeLuks(key=self.key), [0]
                        prepare(luks)
                        opened_before = bool(luks.tpm_knows)
                        answer = luks.__class__.__call__

                        def cut(self_, args, **kwargs):
                            count[0] += 1
                            if count[0] == step + 1:
                                if halfway and "--tpm2-device=auto" in args:  # the slot is written before its token
                                    self_.slots[str(max(map(int, self_.slots)) + 1)] = "<slot without a token>"
                                raise Cut
                            return answer(self_, args, **kwargs)
                        with mock.patch.object(FakeLuks, "__call__", cut):
                            try:
                                self.boot("recovery", self.INSTALLED, luks)
                            except Cut:
                                pass
                        self.assertEqual(luks.slots["0"], self.key)
                        if opened_before:
                            self.assertTrue(self.opens_by_itself(), "the cut cost the drive its automatic unlock")
                        method = "tpm2" if self.opens_by_itself() else "recovery"
                        self.boot(method, self.INSTALLED, luks)
                        self.assertTrue(self.opens_by_itself())
                        self.assertEqual(len(self.sealed()), 1)
                        self.assertEqual(len(luks.slots), 2, "a slot was left over")
                        self.assertEqual(list((self.var / "lib/appmage/security/disk").glob("reseal-*")), [])

    def test_a_failed_reseal_leaves_a_notice_and_never_a_brick(self):
        luks = FakeLuks(key=self.key, fail=("systemd-cryptenroll",))
        rc, _calls, state = self.boot("recovery", disk.installed_state(True, now=1), luks)
        self.assertEqual((rc, state["resealNotice"], self.sealed()), (1, "failed", ["install"]))
        self.assertTrue(state["encrypted"])

    def test_an_enroll_that_writes_no_slot_is_a_failed_reseal(self):
        # Never "done" without a TPM2 slot on the drive.
        luks = FakeLuks(key=self.key)
        del luks.tokens["1"], luks.slots["1"]
        with mock.patch.object(disk, "enroll_command", return_value=["true"]):
            rc, _calls, state = self.boot("recovery", disk.installed_state(True, now=1), luks)
        self.assertEqual((rc, state["resealNotice"]), (1, "failed"))

    def test_only_a_clear_answer_of_the_tpm_condemns_an_entry(self):
        token = {"tpm2-blob": sealed_blob("x")}
        for code, stderr, verdict in ((0, "", True), (1, "ERROR: Eys_Load(0x1DF) - tpm:parameter(1):integrity check failed", False),
                                      (1, "ERROR: Eys_Load(0x2D5) - tpm:parameter(2):structure is the wrong size", False),
                                      (1, "ERROR: Eys_Load(0x921) - tpm:warn(2.0): lockout", None),
                                      (1, "ERROR: Eys_Load(0x18B) - tpm:handle(1):the handle is not correct", None), (1, "", None)):
            with self.subTest(stderr=stderr), mock.patch.object(disk, "LOG"):
                self.assertIs(disk.sealed_to_this_tpm(token, lambda *a, **k: done("", code, stderr), self.var / "run"), verdict)
        for blob in (None, "?", ["a", "b"], sealed_blob("x")[:8]):
            self.assertIsNone(disk.sealed_to_this_tpm({"tpm2-blob": blob}, lambda *a, **k: self.fail("not to be asked"), self.var / "run"))

    def test_a_lost_machine_is_never_resealed_automatically(self):
        rc, calls, _state = self.boot("recovery", {**disk.installed_state(True, now=1), "lost": True})
        self.assertEqual((rc, self.enrolls(calls)), (0, []))

    def test_a_report_lost_that_lands_while_waiting_for_the_lock_wins(self):
        # Root1's Report lost holds the same lock: the boot re-seal re-reads state.json under it,
        # so it neither re-seals nor writes its stale copy over "lost" (§5.6).
        real_lock = disk.state_lock

        @__import__("contextlib").contextmanager
        def lost_meanwhile(lock_dir=None, timeout=None):
            with real_lock(lock_dir, timeout):
                state = disk.read_state(self.var)
                disk.write_state(self.var, {k: v for k, v in {**state, "lost": {"at": 3, "by": "portal"}}.items()
                                            if k != "schemaVersion"})
                yield
        with mock.patch.object(disk, "state_lock", side_effect=lost_meanwhile):
            rc, calls, state = self.boot("recovery", {**disk.installed_state(True, now=1), "firstBootResealDone": True})
        self.assertEqual((rc, self.enrolls(calls)), (0, []))
        self.assertEqual(state["lost"], {"at": 3, "by": "portal"})

    def test_the_boot_reseal_waits_for_the_lock(self):
        import threading
        lock = self.var / "lock"
        finished = threading.Event()
        with disk.state_lock(lock):
            worker = threading.Thread(target=lambda: (self.boot("recovery", disk.installed_state(True, now=1)), finished.set()))
            worker.start()
            self.assertFalse(finished.wait(0.5), "the re-seal ran while Report lost held the lock")
        worker.join(10)
        self.assertTrue(finished.is_set())

    def test_unprotected_machines_are_left_alone(self):
        rc, calls, _state = self.boot(None, disk.installed_state(False, "no-tpm"))
        self.assertEqual((rc, calls), (0, []))

    def test_the_service_writes_only_its_own_paths(self):
        unit = FIRSTBOOT_UNIT.read_text()
        self.assertIn("ProtectSystem=strict", unit)
        self.assertIn("ConditionPathExists=/var/lib/appmage/security/disk/state.json", unit)
        writable = next(line for line in unit.splitlines() if line.startswith("ReadWritePaths="))
        self.assertEqual(writable.split("=", 1)[1].split(), ["/var/lib/appmage/security", "-/run/appmage", "-/run/cryptsetup"])


class DriveThatDoesNotAnswer(unittest.TestCase):
    def test_a_time_limit_is_a_plain_error_of_this_module(self):
        def never(args, **_):
            raise subprocess.TimeoutExpired(args, 60)
        for call in (lambda: disk.luks_metadata("/dev/none", never), lambda: disk.import_token("/dev/none", {"type": "x"}, never)):
            with self.assertRaises(disk.DiskProtectionError):
                call()


class InstallerSandbox(unittest.TestCase):
    """§5.9: every scratch path is under a writable root of installerd's sandbox."""

    def test_scratch_lives_under_run_appmage_and_cryptsetup_may_lock(self):
        unit = INSTALLERD_UNIT.read_text()
        self.assertIn("ProtectSystem=strict", unit)
        writable = " ".join(line.split("=", 1)[1] for line in unit.splitlines() if line.startswith("ReadWritePaths="))
        self.assertIn("/run/appmage", writable)
        # /run/cryptsetup (cryptsetup's locks) and /run/systemd/mount-root (where repart's
        # "(sd-copy)" mounts the new file system; systemd 257-262) may not exist on a fresh
        # live boot and ProtectSystem=strict makes /run read-only: RuntimeDirectory= makes
        # both before the sandbox, writable. Never ReadWritePaths= of a path that may be
        # missing: that fails the unit's namespace setup for every exec (test VM e2e 2026-12-17).
        runtime = " ".join(line.split("=", 1)[1] for line in unit.splitlines() if line.startswith("RuntimeDirectory="))
        self.assertEqual(sorted(runtime.split()), ["cryptsetup", "systemd/mount-root"])
        self.assertIn("RuntimeDirectoryPreserve=yes", unit)
        self.assertNotIn("/run/cryptsetup", writable.split())
        self.assertNotIn("mount-rootfs", writable)
        self.assertEqual(disk.SCRATCH_ROOT, pathlib.Path("/run/appmage"))
        source = (LIB / "appmage-installerd.py").read_text() + (LIB / "appmage_disk_protection.py").read_text()
        self.assertNotIn('dir="/run")', source)
        self.assertNotIn("dir='/run')", source)


class RedactKeepsTheError(unittest.TestCase):
    def test_progress_bars_dropped_and_the_tail_kept(self):
        noise = "\u2592" * 4000 + "\r" + "\u2591" * 400 + "\r"
        text = disk.redact(noise + "Failed to open TPM: No such device\n")
        self.assertIn("Failed to open TPM: No such device", text)
        self.assertNotIn("\u2592", text)


class InitrdUnlock(unittest.TestCase):
    """§5.4: the unlock script's pieces, run with bash and stub tools."""

    def setUp(self):
        self.work = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.work, ignore_errors=True)
        self.bin = self.work / "bin"
        self.bin.mkdir()

    def stub(self, name, body):
        path = self.bin / name
        path.write_text("#!/usr/bin/env bash\n" + body + "\n")
        path.chmod(0o755)

    def bash(self, code, env=None):
        script = f'source "{UNLOCK_SCRIPT}"\n{code}\n'
        return subprocess.run(["bash", "-c", script], capture_output=True, text=True, timeout=30,
                              env={**os.environ, "PATH": f"{self.bin}:{os.environ['PATH']}",
                                   "APPMAGE_UNLOCK_STRINGS": str(STRINGS), **(env or {})})

    def test_sourcing_runs_nothing(self):
        result = self.bash("echo sourced")
        self.assertEqual((result.returncode, result.stdout), (0, "sourced\n"))

    def test_keys_are_normalized_like_the_installer(self):
        key = recovery_key.make()
        typed = key.upper().replace("-", " ")
        result = self.bash(f'normalize_key "{typed}"')
        self.assertEqual(result.stdout, key)
        self.assertNotEqual(self.bash('normalize_key "not-a-key"').returncode, 0)

    def test_the_prompt_speaks_the_recorded_language_and_falls_back_to_english(self):
        self.assertEqual(self.bash('LANGUAGE=ta; say title').stdout.strip(), "இந்தக் கணினியின் மீட்பு விசையை உள்ளிடவும்")
        self.assertEqual(self.bash('LANGUAGE=xx; say wrong').stdout.strip(), "That key didn't work.\\nCheck it and try again.")
        metadata = {"tokens": {"0": {"type": "systemd-tpm2", "keyslots": ["1"]},
                               "1": {"type": "appmage-locale", "keyslots": [], "language": "hi"}}}
        self.stub("cryptsetup", f"echo '{json.dumps(metadata, indent=2)}'")
        self.assertEqual(self.bash('prompt_language /dev/vdb5').stdout.strip(), "hi")

    def test_a_wrong_key_asks_again_and_the_key_reaches_cryptsetup_on_stdin_only(self):
        key = recovery_key.make()
        log = self.work / "log"
        answers = self.work / "answers"
        answers.write_text(f"{recovery_key.make()}\nnonsense\n{key.upper()}\n")
        self.stub("systemd-ask-password", f'echo "ask $*" >> {log}; n=$(cat {self.work}/n 2>/dev/null || echo 0); '
                                          f'n=$((n+1)); echo $n > {self.work}/n; sed -n "${{n}}p" {answers}')
        self.stub("cryptsetup", f'if [[ "$1" == luksDump ]]; then echo "{{}}"; exit 0; fi; '
                                f'echo "argv $*" >> {log}; read -r k; echo "stdin $k" >> {log}; '
                                f'[[ "$k" == "{key}" ]] && exit 0 || exit 2')
        self.stub("plymouth", f'echo "plymouth $*" >> {log}')
        self.stub("sleep", "true")
        result = self.bash("ask_recovery_key /dev/vdb5")
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = log.read_text().splitlines()
        argv = [line for line in lines if line.startswith(("argv", "ask"))]
        self.assertFalse(any(key in line for line in argv), "never in argv")
        self.assertEqual([line for line in lines if line.startswith("stdin")][-1], f"stdin {key}")
        self.assertEqual(len([line for line in lines if line.startswith("stdin")]), 2, "the nonsense never reached cryptsetup")
        self.assertIn("Enter this computer's recovery key", argv[0])
        self.assertEqual(sum("That key didn't work" in line for line in lines), 2)
        self.assertNotIn(key, result.stderr)

    def test_a_tpm_that_stops_answering_ends_in_the_prompt_not_a_spinner(self):
        # 2026-12-17: a kept install sat 12 minutes on "A start job is running for Unlock the
        # AppMageOS var partition" with no prompt. The unseal has a deadline, then the prompt.
        (self.work / "tpmrm0").write_text("")
        self.stub("cryptsetup", 'echo \'{"tokens":{"0":{"type":"systemd-tpm2","keyslots":["1"]}}}\'')
        self.stub("systemd-cryptsetup", 'if [[ "$1" == attach ]]; then exec sleep 600; fi')
        started = __import__("time").monotonic()
        result = self.bash("ensure_enter_initrd_measured() { :; }\ntry_tpm2 /dev/vdb5; echo rc=$?",
                           {"APPMAGE_TPM_ATTACH_S": "1", "APPMAGE_TPM_DEVICE": str(self.work / "tpmrm0")})
        self.assertIn("rc=1", result.stdout)
        self.assertLess(__import__("time").monotonic() - started, 15)
        self.assertIn("asking for the recovery key", result.stderr)

    def test_the_prompt_has_an_agent_without_plymouth_too(self):
        unit = UNLOCK_UNIT.read_text()
        wants = " ".join(line.split("=", 1)[1] for line in unit.splitlines() if line.startswith("Wants="))
        self.assertIn("systemd-ask-password-plymouth.path", wants.split())
        self.assertIn("systemd-ask-password-console.path", wants.split())

    def fake_disks(self, boot_disk_has_var=True, other_var=True):
        """sysfs/dev with a boot disk vdb (ESP vdb1, maybe var vdb3) and another disk sda (maybe var sda2)."""
        sys_block, dev = self.work / "sys", self.work / "dev"
        (dev / "disk/by-partuuid").mkdir(parents=True)
        parts = {"vdb": [("vdb1", "EFI"), ("vdb2", "root")] + ([("vdb3", "var")] if boot_disk_has_var else []),
                 "sda": [("sda1", "EFI")] + ([("sda2", "var")] if other_var else [])}
        for disk_name, entries in parts.items():
            for part, label in entries:
                directory = sys_block / disk_name / part
                directory.mkdir(parents=True)
                (directory / "partition").write_text("1")
                (directory / "uevent").write_text(f"DEVNAME={part}\nPARTNAME={label}\n")
                (sys_block / part).symlink_to(directory)
                (dev / part).write_text("")
        (dev / "disk/by-partuuid/esp-uuid").symlink_to(dev / "vdb1")
        return {"APPMAGE_SYS_BLOCK": str(sys_block), "APPMAGE_DEV_ROOT": str(dev)}

    def resolve(self, env, uuid="esp-uuid"):
        self.stub("udevadm", "true")
        self.stub("sleep", f'echo slept >> {self.work}/sleeps')
        fake_uuid = f'boot_partuuid() {{ echo {uuid}; }}' if uuid else 'boot_partuuid() { return 1; }'
        # The script counts whole seconds: a wait of 1 can end at once when the second changes, a wait of 2 lasts at least 1 s.
        return self.bash(f'{fake_uuid}\nDEVICE_WAIT_S=2\nresolve_var', env)

    def test_var_comes_from_the_boot_disk(self):
        env = self.fake_disks()
        self.assertEqual(self.resolve(env).stdout.strip(), f"{self.work}/dev/vdb3")

    def test_a_known_boot_disk_without_var_never_borrows_another_disks(self):
        # A live stick next to an installed disk: the stick has no var, the disk does.
        env = self.fake_disks(boot_disk_has_var=False)
        result = self.resolve(env)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout.strip(), "")
        self.assertTrue((self.work / "sleeps").exists(), "the wait sleeps between looks (no busy spin)")

    def test_the_only_var_is_a_fallback_only_when_the_boot_partition_is_unknown_or_missing(self):
        env = self.fake_disks(boot_disk_has_var=False)
        self.assertEqual(self.resolve(env, uuid=None).stdout.strip(), f"{self.work}/dev/sda2")
        self.assertEqual(self.resolve(env, uuid="not-here").stdout.strip(), f"{self.work}/dev/sda2")

    def pcrphase(self, condition="yes", active="active", logged=False):
        measure_log = self.work / "tpm2-measure.log"
        if logged:
            measure_log.write_text('\x1e{"pcr":11,"content":{"string":"enter-initrd","eventType":"phase"}}\n')
        self.stub("systemctl", f'case "$*" in *ConditionResult*) echo {condition};; *ActiveState*) echo {active};; esac')
        self.stub("pcrextend", f'echo "extend $*" >> {self.work}/extends')
        return {"APPMAGE_MEASURE_LOG": str(measure_log), "APPMAGE_PCREXTEND": str(self.bin / "pcrextend"),
                "APPMAGE_PCREXTEND_MARKER": str(self.work / "marker")}

    def extends(self):
        path = self.work / "extends"
        return path.read_text().splitlines() if path.exists() else []

    def test_a_late_tpm_gets_its_enter_initrd_measurement_exactly_once(self):
        env = self.pcrphase()
        self.bash("ensure_enter_initrd_measured; ensure_enter_initrd_measured", env)
        self.assertEqual(self.extends(), ["extend --graceful enter-initrd"])

    def test_pcr_11_is_never_extended_twice_or_on_an_unmeasured_boot(self):
        for env in (self.pcrphase(logged=True), self.pcrphase(condition="no"), self.pcrphase(active="failed")):
            self.bash("ensure_enter_initrd_measured", env)
        self.assertEqual(self.extends(), [])

    def test_the_unlock_waits_for_the_tpm_and_the_enter_initrd_phase(self):
        unit = UNLOCK_UNIT.read_text()
        self.assertIn("Wants=tpm2.target", unit)
        after = " ".join(line.split("=", 1)[1] for line in unit.splitlines() if line.startswith("After="))
        for name in ("tpm2.target", "systemd-pcrphase-initrd.service", "cryptsetup-pre.target"):
            self.assertIn(name, after.split())
        script = UNLOCK_SCRIPT.read_text()
        self.assertIn("/usr/lib/systemd/systemd-pcrextend", script)
        self.assertLess(script.index("  ensure_enter_initrd_measured\n"), script.index("systemd-cryptsetup attach"))

    def test_the_initrd_is_not_finished_before_its_own_units_are(self):
        """A target doesn't wait for a unit with DefaultDependencies=no that it pulls in, unless the unit says Before=.
        The initrd then counted as finished during the unlock, "leave-initrd" was measured, and the TPM slot stayed shut."""
        directory = INITRD / "systemd/system"
        units = {path.name: path.read_text() for path in directory.glob("*.service")}
        self.assertIn(UNLOCK_UNIT.name, units)
        for link in [*directory.glob("*.requires/*"), *directory.glob("*.wants/*")]:
            pulled, by = link.name, link.parent.name.rsplit(".", 1)[0]
            with self.subTest(unit=pulled, by=by):
                before = " ".join(line.split("=", 1)[1] for line in units[pulled].splitlines() if line.startswith("Before="))
                self.assertIn(by, before.split())
                self.assertIn("initrd-root-fs.target", before.split())

    def test_the_unit_orders_before_etc_setup_and_never_times_out(self):
        unit = UNLOCK_UNIT.read_text()
        for line in ("DefaultDependencies=no", "Before=appmage-initrd-etc-setup.service initrd-root-fs.target initrd-switch-root.target",
                     "TimeoutStartSec=infinity", "RequiredBy=appmage-initrd-etc-setup.service"):
            self.assertIn(line, unit)
        link = INITRD / "systemd/system/appmage-initrd-etc-setup.service.requires/appmage-initrd-var-unlock.service"
        self.assertEqual(os.readlink(link), "../appmage-initrd-var-unlock.service")

    def test_etc_setup_mounts_the_unlocked_container_or_the_boot_disks_var(self):
        text = ETC_SETUP.read_text()
        self.assertIn("source_device=/dev/mapper/var", text)
        self.assertLess(text.index("source_device=/dev/mapper/var"), text.index('mount -t btrfs -o noatime,compress=zstd "$source_device"'))

    def test_the_prompt_strings_are_generated_from_the_dictionaries(self):
        result = subprocess.run([sys.executable, str(ROOT / "scripts/generate-initrd-unlock-strings.py"), "--check"],
                                capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_the_initrd_has_the_ciphers_and_tpm_drivers(self):
        conf = (ROOT / "mkosi.conf").read_text()
        line = next(l for l in conf.splitlines() if l.startswith("KernelModulesInitrdInclude="))
        for piece in ("drivers/md", "^crypto/", "^arch/x86/crypto/", "drivers/char/tpm/"):
            self.assertIn(piece, line)

    def test_the_initrd_carries_grep_for_the_unlock(self):
        # mkosi's default initrd has no grep: the unlock then never found the boot disk's
        # var and a protected install came up without it (test VM e2e, 2026-12-17).
        self.assertIn("grep ", UNLOCK_SCRIPT.read_text())
        lines = (ROOT / "mkosi.conf").read_text().splitlines()
        start = lines.index("InitrdPackages=")
        packages = []
        for line in lines[start + 1:]:
            if not line.startswith((" ", "\t")):
                break
            if line.strip() and not line.strip().startswith("#"):
                packages.append(line.strip())
        self.assertIn("grep", packages)


class UkifyWrapper(unittest.TestCase):
    """§5.3 / Q2: every UKI gets an enter-initrd-only signature with the unlock key."""

    def setUp(self):
        self.wrapper = load_script(UKIFY_WRAPPER, "appmage_ukify_wrapper")
        self.dir = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        for name in ("unlock.key", "unlock.crt", "unlock.pub"):
            (self.dir / name).write_text("x")

    def wrap(self, args):
        with mock.patch.object(self.wrapper, "UNLOCK_KEY", self.dir / "unlock.key"), \
                mock.patch.object(self.wrapper, "UNLOCK_CERT", self.dir / "unlock.crt"), \
                mock.patch.object(self.wrapper, "UNLOCK_URI", self.dir / "unlock.uri"), \
                mock.patch.object(self.wrapper, "HERE", self.dir), \
                mock.patch.object(self.wrapper, "mkosi_public_key", return_value="/tmp/mkosi.pub"):
            return self.wrapper.with_unlock_signature(args)

    def test_a_signed_build_gets_the_unlock_pair_for_enter_initrd_only(self):
        args = ["build", "--pcr-banks", "sha256", "--pcr-certificate", "/w/mkosi.crt", "--pcr-private-key", "/w/mkosi.key"]
        out = self.wrap(args)
        self.assertEqual(out[:len(args)], args)
        tail = out[len(args):]
        phases = [a for a in tail if a.startswith("--phases=")]
        self.assertEqual(phases[0].count(":ready"), 2, "mkosi's key signs every phase, with and without var-decided")
        self.assertEqual(phases[1], "--phases=enter-initrd")
        self.assertIn("--pcrpkey=/tmp/mkosi.pub", tail, ".pcrpkey stays mkosi's key")
        self.assertEqual(tail[tail.index("--pcr-private-key") + 1], str(self.dir / "unlock.key"))
        self.assertLess(tail.index(phases[0]), tail.index("--pcr-private-key"))

    def test_everything_else_passes_through(self):
        for args in (["--version"], ["build", "--linux", "k"], ["inspect", "x.efi"]):
            self.assertEqual(self.wrap(args), args)

    def run_command(self, real, args):
        with mock.patch.object(self.wrapper, "with_unlock_signature", side_effect=lambda given: [*given, "--phases=x"]):
            return subprocess.run(self.wrapper.command(args, str(real)), capture_output=True, text=True)

    def test_the_real_ukify_gets_our_phase_and_its_own_arguments(self):
        real = self.dir / "ukify"
        real.write_text("import sys\nKNOWN_PHASES = ('enter-initrd',)\n"
                        "def main():\n    print(KNOWN_PHASES, sys.argv[1:], __name__ in sys.modules)\n")
        run = self.run_command(real, ["build", "--linux", "k"])
        self.assertEqual(run.stdout.strip(), "('enter-initrd', 'var-decided') ['build', '--linux', 'k', '--phases=x'] True", run.stderr)
        real.write_text("def main():\n    print('signed without our phase')\n")
        run = self.run_command(real, ["build"])
        self.assertNotEqual(run.returncode, 0)
        self.assertNotIn("signed", run.stdout)

    def test_the_ukify_of_the_build_takes_every_phase_path(self):
        real = next((p for p in (ROOT / "mkosi.tools/usr/bin/ukify", pathlib.Path("/usr/bin/ukify")) if p.is_file()), None)
        if real is None or not importlib.util.find_spec("pefile"):
            self.skipTest("no ukify here; the image build asks it (scripts/build-os.sh)")
        run = subprocess.run(self.wrapper.command(["check-phases"], str(real)), capture_output=True, text=True)
        self.assertEqual((run.returncode, run.stdout.strip()), (0, "ukify takes 9 phase paths"), run.stderr)

    def test_the_build_asks_ukify_before_it_makes_the_image(self):
        text = (ROOT / "scripts/build-os.sh").read_text()
        self.assertLess(text.index('ukify" check-phases'), text.index('sudo "$MKOSI_BIN" "${ARGS[@]}"'))

    def test_a_missing_key_fails_the_build(self):
        (self.dir / "unlock.key").unlink()
        with self.assertRaises(SystemExit):
            self.wrap(["build", "--pcr-private-key", "/k", "--pcr-certificate", "/c"])

    def test_a_release_build_signs_the_unlock_pair_on_the_hardware_key(self):
        uri = "pkcs11:token=Pico-HSM;id=%04;type=private?pin-source=file:/run/user/1000/appmage-release-pin/pin"
        (self.dir / "unlock.key").unlink()
        (self.dir / "unlock.uri").write_text(uri + "\n")
        args = ["build", "--signing-provider", "pkcs11", "--pcr-certificate", "/w/sb.crt",
                "--pcr-private-key", "pkcs11:token=Pico-HSM;id=%05;type=private"]
        tail = self.wrap(args)[len(args):]
        self.assertEqual(tail[tail.index("--pcr-private-key") + 1], uri)
        self.assertEqual(tail[-1], "--phases=enter-initrd")

    def test_the_two_pcr_keys_are_never_mixed_between_board_and_file(self):
        with self.assertRaises(SystemExit):  # mkosi signs on the board, the unlock key is a file
            self.wrap(["build", "--signing-provider", "pkcs11", "--pcr-private-key", "pkcs11:id=%05", "--pcr-certificate", "/c"])

    def test_a_release_build_never_reads_the_old_key_folder(self):
        for script in ("scripts/build-os.sh", "scripts/prepare-pcr-unlock-key.sh"):
            text = (ROOT / script).read_text()
            code = "\n".join(line for line in text.splitlines() if not line.lstrip().startswith("#"))
            self.assertNotIn("APPMAGE_KEYS_DIR", code, script)
        build = (ROOT / "scripts/build-os.sh").read_text()
        self.assertIn("--secure-boot-key-source=provider:pkcs11", build)
        self.assertIn("--sign-expected-pcr-key-source=provider:pkcs11", build)

    def test_the_build_wires_it_and_ships_only_the_public_key(self):
        build = (ROOT / "scripts/build-os.sh").read_text()
        self.assertIn('scripts/prepare-pcr-unlock-key.sh "$PROFILE" "$PCR_TOOLS_DIR" "$BUILD_TREE"', build)
        self.assertIn('--extra-search-path="$PCR_TOOLS_DIR"', build)
        prepare = (ROOT / "scripts/prepare-pcr-unlock-key.sh").read_text()
        self.assertIn('"$IMAGE_TREE/usr/lib/appmage/tpm2-pcr-unlock-public-key.pem"', prepare)
        self.assertNotIn('"$key" "$IMAGE_TREE', prepare)
        self.assertIn("rsa:2048", prepare)


class LoaderEditorOff(unittest.TestCase):
    """§5.3: an installed systemd-boot never lets the menu edit the command line."""

    def test_editor_no_replaces_any_editor_line(self):
        sys.modules.setdefault("tests.installer_test_support", importlib.import_module("tests.installer_test_support"))
        from tests.installer_test_support import load_installer
        installer = load_installer("appmage_installerd_disk_protection")
        work = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, work, ignore_errors=True)
        conf = work / "loader.conf"
        conf.write_text("timeout 0\neditor yes\nconsole-mode keep\n")
        installer.ensure_loader_editor_off(conf)
        self.assertEqual(conf.read_text(), "timeout 0\nconsole-mode keep\neditor no\n")
        installer.ensure_loader_editor_off(conf)
        self.assertEqual(conf.read_text().count("editor"), 1)


class NormalStartAfterAnUpdate(unittest.TestCase):
    """systemd-boot does not remember an entry it started once (LoaderEntryOneShot): the new release writes the
    remembered entry itself, or the next plain start goes back to the previous release."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.vars = pathlib.Path(temp.name)

    def variable(self, name):
        return self.vars / f"{name}-{disk.LOADER_GUID}"

    def put(self, name, entry, attributes):
        self.variable(name).write_bytes(attributes.to_bytes(4, "little") + (entry + "\0").encode("utf-16-le"))

    def test_the_started_entry_replaces_the_previous_release(self):
        self.put("LoaderEntrySelected", "appmageos_0.3.1.efi", 6)
        for before in (None, "appmageos_0.3.0.efi", "appmageos_0.3.1.efi"):
            if before:
                self.put("LoaderEntryLastBooted", before, 7)
            disk.remember_started_entry("appmageos_0.3.1.efi", self.vars)
            self.assertEqual((7).to_bytes(4, "little") + "appmageos_0.3.1.efi\0".encode("utf-16-le"),
                             self.variable("LoaderEntryLastBooted").read_bytes()[:4 + 2 * 20])

    def test_another_entry_than_the_update_is_not_remembered(self):
        self.put("LoaderEntrySelected", "appmageos_0.3.0.efi", 6)
        with self.assertRaises(RuntimeError):
            disk.remember_started_entry("appmageos_0.3.1.efi", self.vars)
        self.assertFalse(self.variable("LoaderEntryLastBooted").exists())


class PlymouthPromptLayout(unittest.TestCase):
    """§8: the recovery prompt's help line (plymouth display-message) and its
    title (the password prompt under the entry) never overlap. Geometry of the
    two-step plugin (plymouth src/plugins/splash/two-step/plugin.c):
    view_show_message puts the message 10 px under the animation when
    MessageBelowAnimation is set; view_show_prompt puts the entry at
    DialogVerticalAlignment, the prompt 10 px under it and the keyboard
    indicator under that."""

    THEMES = (ROOT / "mkosi.extra/usr/share/plymouth/themes/appmage",
              ROOT / "mkosi.initrd.include/mkosi.extra/usr/share/plymouth/themes/appmage")
    LINE = 24          # one Adwaita Sans 12 line, generously
    MESSAGE_LINES = 2  # scripts/generate-initrd-unlock-strings.py PAGE_LINES
    INDICATOR = 50     # keyboard / keymap indicator (keymap-render.png height)

    @staticmethod
    def png_size(path):
        data = path.read_bytes()[16:24]
        return int.from_bytes(data[:4], "big"), int.from_bytes(data[4:], "big")

    def settings(self, theme):
        import configparser
        config = configparser.ConfigParser()
        config.read(theme / "appmage.plymouth")
        return config["two-step"]

    def test_the_help_line_is_clear_of_the_prompt_and_its_indicator(self):
        for theme in self.THEMES:
            two_step = self.settings(theme)
            self.assertEqual(two_step.get("MessageBelowAnimation"), "true")
            animation_h = self.png_size(theme / "animation-0001.png")[1]
            entry_h = max(self.png_size(theme / "entry.png")[1], self.png_size(theme / "lock.png")[1])
            for height in (600, 720, 768, 800, 900, 1024, 1080, 1200, 1440, 1600, 2160):
                animation_y = (height - animation_h) * float(two_step["VerticalAlignment"])
                message = (animation_y + animation_h + 10, animation_y + animation_h + 10 + self.MESSAGE_LINES * self.LINE)
                dialog_y = (height - entry_h) * float(two_step["DialogVerticalAlignment"])
                prompt_top = dialog_y + entry_h + 10
                dialog_bottom = prompt_top + self.LINE + self.INDICATOR * 1.5
                with self.subTest(theme=theme.parent.parent.parent.parent.parent.name, height=height):
                    self.assertLess(dialog_bottom, message[0], "the help line overlaps the prompt")
                    watermark = self.png_size(theme / "watermark.png")[1]
                    watermark_y = (height - watermark) * float(two_step["WatermarkVerticalAlignment"])
                    self.assertLessEqual(message[1], watermark_y, "the help line runs into the watermark")

    def test_every_message_is_one_that_plymouth_shows(self):
        # Plymouth's client ends on a message of more than 255 bytes, and nothing is drawn of a line wider than the screen.
        rows = [line.split("\t") for line in STRINGS.read_text().splitlines() if not line.startswith("#")]
        self.assertEqual({row[0] for row in rows}, {"en", "es", "ar", "hi", "ta"})
        for language, string_id, text in rows:
            message = text.replace("\\n", "\n")
            with self.subTest(language=language, id=string_id):
                self.assertLessEqual(len(message.encode()), 255)
                self.assertLessEqual(max(map(len, message.split("\n"))), 80)
                self.assertLessEqual(len(message.split("\n")), self.MESSAGE_LINES)

    def test_the_dialog_does_not_sit_on_the_firmware_logo(self):
        # The firmware (BGRT) logo is drawn around the middle of the screen.
        for theme in self.THEMES:
            two_step = self.settings(theme)
            if 0.3 <= float(two_step["DialogVerticalAlignment"]) <= 0.65:
                self.assertEqual(two_step.get("DialogClearsFirmwareBackground"), "true")

    def test_the_live_and_initrd_themes_are_the_same(self):
        live, initrd = self.THEMES
        self.assertEqual((live / "appmage.plymouth").read_text(), (initrd / "appmage.plymouth").read_text())


if __name__ == "__main__":
    unittest.main()
