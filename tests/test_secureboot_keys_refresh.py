"""An installed ESP's Secure Boot enrollment files follow the current layout.

Images before 2026-12-17 carried loader/keys/auto with only our key (enrolling it removes
Microsoft's). The update finalize step, the first good boot of a new release and the
installer's boot-image refresh remove that folder when it holds only AppMageOS
certificates, install loader/keys/AppMageOS and make loader.conf say
`secure-boot-enroll manual`. A folder with anything else in it is never removed.
Spec: project/docs/architecture/specs/release-engineering.md (Enrollment keeps Microsoft's
certificates).
"""
import errno
import importlib.machinery
import importlib.util
import io
import json
import os
import pathlib
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
import uuid
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[1]
LIB = ROOT / "mkosi.extra/usr/lib/appmage"
SIGNERS = ROOT / "mkosi.extra/usr/share/appmage/secureboot/start-program-signers"
sys.path.insert(0, str(LIB))
import appmage_secureboot_keys as sbkeys  # noqa: E402
from tests.installer_test_support import start_program  # noqa: E402

IMAGE_CERTIFICATE = sbkeys.IMAGE_CERTIFICATE

ZERO = uuid.UUID(int=0)
PKCS7 = uuid.UUID("4aafd29d-68df-49ee-8aa9-347d375665a7")
X509 = uuid.UUID("a5c059a1-94e4-4aa7-87b5-ab155c2bf072")
SHA256 = uuid.UUID("c1c41626-504c-4092-aca9-41f936934328")


def auth_file(entries):
    """A time-based authenticated variable: EFI_TIME + WIN_CERTIFICATE_UEFI_GUID (dummy PKCS7)
    + one EFI_SIGNATURE_LIST per (type, owner, payload)."""
    pkcs7 = b"\x30\x03\x02\x01\x00"
    out = b"\0" * 16 + struct.pack("<IHH", 24 + len(pkcs7), 0x0200, 0x0EF1) + PKCS7.bytes_le + pkcs7
    for sig_type, owner, payload in entries:
        size = 16 + len(payload)
        out += sig_type.bytes_le + struct.pack("<III", 28 + size, 0, size) + owner.bytes_le + payload
    return out


def openssl(*args, cwd):
    subprocess.run(["openssl", *args], cwd=cwd, check=True, capture_output=True, timeout=60)


def der(path):
    return subprocess.run(["openssl", "x509", "-in", str(path), "-outform", "DER"],
                          check=True, capture_output=True, timeout=30).stdout


@unittest.skipUnless(shutil.which("openssl"), "needs the openssl command")
class _EspFixture(unittest.TestCase):
    """Certificates (our root + signing leaf, someone else's, a stand-in Microsoft one) and an ESP."""

    @classmethod
    def setUpClass(cls):
        cls.certs = pathlib.Path(tempfile.mkdtemp())
        c = cls.certs
        subj = lambda cn: ["-subj", f"/CN={cn}"]  # noqa: E731
        openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "root.key", "-out", "root.crt",
                "-days", "3650", *subj("AppMageOS Secure Boot Root"), "-addext", "basicConstraints=critical,CA:TRUE",
                "-addext", "keyUsage=critical,keyCertSign,cRLSign", cwd=c)
        openssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "leaf.key", "-out", "leaf.csr",
                *subj("AppMageOS Secure Boot Signing"), cwd=c)
        openssl("x509", "-req", "-in", "leaf.csr", "-CA", "root.crt", "-CAkey", "root.key", "-CAcreateserial",
                "-out", "leaf.crt", "-days", "3650", cwd=c)
        openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "other.key", "-out", "other.crt",
                "-days", "3650", *subj("Someone Else"), cwd=c)
        openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ms.key", "-out", "ms.crt",
                "-days", "3650", *subj("Microsoft Corporation UEFI CA 2023"), cwd=c)
        cls.root, cls.leaf, cls.other, cls.ms = (der(c / f"{n}.crt") for n in ("root", "leaf", "other", "ms"))

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.certs, ignore_errors=True)

    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.esp = self.tmp / "esp"
        (self.esp / "loader").mkdir(parents=True)
        self.conf = self.esp / "loader/loader.conf"
        self.conf.write_text("#timeout 3\ntimeout 5\ndefault @saved\neditor no\n")
        # Nothing from the build host's own /usr.
        for name, place in (("SHIPPED_KEYS", self.tmp / "no-shipped-keys"), ("IMAGE_CERTIFICATE", self.tmp / "no.crt"),
                            ("RELEASE_CERTIFICATES", SIGNERS)):
            patcher = mock.patch.object(sbkeys, name, place)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.efivars = self.tmp / "efivars"
        self.efivars.mkdir()
        patcher = mock.patch.object(sbkeys.disk_protection, "EFIVARS", self.efivars)
        patcher.start()
        self.addCleanup(patcher.stop)

    def new_keys(self, ours=None):
        """The current image's AppMageOS folder (ours under our GUID + Microsoft's)."""
        ours = ours or self.root
        folder = self.tmp / "medium-keys" / sbkeys.ENROLL_NAME
        folder.mkdir(parents=True, exist_ok=True)
        pk = [(X509, sbkeys.APPMAGE_OWNER, ours)]
        lists = [(X509, sbkeys.APPMAGE_OWNER, ours), (X509, sbkeys.MICROSOFT_OWNER, self.ms)]
        (folder / "PK.auth").write_bytes(auth_file(pk))
        (folder / "KEK.auth").write_bytes(auth_file(lists))
        (folder / "db.auth").write_bytes(auth_file(lists))
        return folder

    def old_auto(self, cert, root=None, owner=ZERO, extra=None):
        """What mkosi/bootctl auto-enrollment wrote: PK, KEK and db, each only CERT, all-zero owner."""
        auto = (root or self.esp) / "loader/keys/auto"
        auto.mkdir(parents=True)
        for name in sbkeys.ENROLL_FILES:
            (auto / name).write_bytes(auth_file([(X509, owner, cert)]))
        for name, data in (extra or {}).items():
            (auto / name).write_bytes(data)
        return auto



class StartProgramOfAnotherSystemTest(_EspFixture):
    """bootctl would replace every older systemd-boot on the EFI partition, also another system's."""

    def program(self, path, signer=None):
        file = self.esp / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(start_program(signer or b""))
        return file

    def may(self):
        self.state = self.tmp / "state" / "start-program"
        return sbkeys.may_update_start_program(lambda: self.esp, self.state), self.state.exists()

    def test_only_ours_or_none_is_updated(self):
        self.assertEqual(self.may(), (True, False))
        self.program("EFI/systemd/systemd-bootx64.efi", der(SIGNERS / "0.3.0.crt"))
        self.assertEqual(self.may(), (True, False))
        self.program("EFI/BOOT/BOOTX64.EFI", self.ms)          # its systemd-boot as the fallback
        self.assertEqual(self.may(), (False, True))
        (self.esp / "EFI/BOOT/BOOTX64.EFI").write_bytes(b"MZ another boot loader")   # bootctl leaves that alone
        self.assertEqual(self.may(), (True, False))
        for signer in (self.other, None):
            self.program("EFI/systemd/systemd-bootx64.efi", signer)
            self.assertEqual(self.may(), (False, True))

    def test_the_start_program_of_every_published_version_is_ours(self):
        # The certificates read out of the start programs of the published 0.2.0 and 0.3.0 images (0.3.1 has the one of 0.3.0).
        self.assertEqual(der(SIGNERS / "0.2.0.crt"), der(ROOT / "signing/appmage-secureboot.crt"))
        openssl("verify", "-CAfile", str(ROOT / "signing/secureboot/enroll/root.crt"), str(SIGNERS / "0.3.0.crt"), cwd=self.tmp)
        for version in ("0.2.0", "0.3.0"):
            self.program("EFI/systemd/systemd-bootx64.efi", der(SIGNERS / f"{version}.crt"))
            self.assertEqual(self.may(), (True, False), version)

    def test_after_a_change_of_the_key_the_old_and_the_new_certificate_are_ours(self):
        for name in ("old", "new", "never-released"):
            openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "k.key", "-out", f"{name}.crt", "-days", "2",
                    "-subj", "/O=AppMage/CN=AppMageOS Secure Boot Signing", cwd=self.tmp)
        listed = self.tmp / "listed"
        listed.mkdir()
        for name in ("old", "new"):
            shutil.copy(self.tmp / f"{name}.crt", listed)
        said = {}
        with mock.patch.object(sbkeys, "RELEASE_CERTIFICATES", listed):
            for name in ("old", "new", "never-released"):
                self.program("EFI/systemd/systemd-bootx64.efi", der(self.tmp / f"{name}.crt"))
                said[name] = self.may()[0]
        self.assertEqual(said, {"old": True, "new": True, "never-released": False})      # the name alone is not enough
        self.assertTrue(sbkeys.is_release_certificate(self.tmp / "new.crt", listed))
        self.assertFalse(sbkeys.is_release_certificate(self.tmp / "never-released.crt", listed))

    def test_the_certificate_this_image_was_signed_with_makes_a_program_ours_whatever_its_name(self):
        for name in ("AppMageOS local dev image key", "mkosi of somebody"):
            openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "image.key", "-out", "image.crt", "-days", "2",
                    "-subj", f"/CN={name}", cwd=self.tmp)
            self.program("EFI/systemd/systemd-bootx64.efi", der(self.tmp / "image.crt"))
            with mock.patch.object(sbkeys, "IMAGE_CERTIFICATE", self.tmp / "no.crt"):
                self.assertEqual(self.may(), (False, True))
            with mock.patch.object(sbkeys, "IMAGE_CERTIFICATE", self.tmp / "image.crt"):
                self.assertEqual(self.may(), (True, False))
                for signer in (self.other, None):       # another system's, and an unsigned one
                    self.program("EFI/systemd/systemd-bootx64.efi", signer)
                    self.assertEqual(self.may(), (False, True))

    def test_the_build_puts_the_certificate_it_signs_with_into_the_image(self):
        build = (ROOT / "scripts/build-os.sh").read_text()
        self.assertIn('"${sb_crt:-$WORKTREE_ROOT/mkosi.crt}" "$BUILD_TREE' + str(IMAGE_CERTIFICATE) + '"', build)

    def test_the_menu_beside_another_system_s_program_is_left_too(self):
        self.program("EFI/systemd/systemd-bootx64.efi", self.other)
        before = self.conf.read_bytes()
        with mock.patch.object(sbkeys, "mounted_boot_roots", return_value=(self.esp, [])):
            sbkeys.refresh_running_system(self.new_keys())
        self.assertEqual(self.conf.read_bytes(), before)
        self.assertFalse((self.esp / "loader/keys").exists())

    def left_alone(self, why, **at):
        self.assertEqual(self.may(), (False, True), at)
        self.assertEqual(self.state.read_text(), f"{why}\n", at)

    def unreadable(self, path):
        """PATH answers with a read error, as on a failing drive: for a folder when it is listed, for a file when it is opened.
        Real modes don't do: the tests may run as root."""
        real_list, real_open, real_scan = os.listdir, io.open, os.scandir

        def refuse(real):
            def call(at=".", *args, **more):
                if not isinstance(at, int) and pathlib.Path(at) == path:
                    raise OSError(errno.EIO, "Input/output error", str(path))
                return real(at, *args, **more)
            return call
        patches = [mock.patch.object(os, "listdir", refuse(real_list)), mock.patch.object(os, "scandir", refuse(real_scan)),
                   mock.patch.object(io, "open", refuse(real_open))]
        for patcher in patches:
            patcher.start()
        return lambda: [patcher.stop() for patcher in patches]

    def test_a_folder_or_program_that_cannot_be_read_is_left_alone(self):
        self.program("EFI/systemd/systemd-bootx64.efi", self.other)
        self.program("EFI/BOOT/BOOTX64.EFI", self.other)
        for path in (".", "EFI", "EFI/systemd", "EFI/BOOT", "EFI/systemd/systemd-bootx64.efi", "EFI/BOOT/BOOTX64.EFI"):
            readable = self.unreadable(self.esp / path)
            try:
                if path == "EFI/BOOT/BOOTX64.EFI":      # the other one is ours, so only this one can stop the update
                    self.program("EFI/systemd/systemd-bootx64.efi", der(SIGNERS / "0.3.0.crt"))
                self.left_alone("unreadable", path=path)
            finally:
                readable()
        self.left_alone("other-system")

    def test_an_empty_or_damaged_program_is_unreadable_not_another_system_s(self):
        whole = start_program(der(SIGNERS / "0.3.0.crt"))
        for name, data in (("empty", b""), ("zeros", b"\0" * 4096), ("no program", b"MZ something"), ("headers only", whole[:100]), ("cut off", whole[:-1])):
            self.program("EFI/systemd/systemd-bootx64.efi").write_bytes(data)
            self.left_alone("unreadable", damage=name)
        self.program("EFI/systemd/systemd-bootx64.efi").write_bytes(whole)
        self.assertEqual(self.may(), (True, False))

    def test_one_of_our_own_certificates_that_cannot_be_read_makes_nothing_foreign(self):
        self.program("EFI/systemd/systemd-bootx64.efi", der(SIGNERS / "0.3.0.crt"))
        readable = self.unreadable(SIGNERS / "0.3.0.crt")
        try:
            self.left_alone("unreadable")
        finally:
            readable()
        readable = self.unreadable(SIGNERS)
        try:
            self.left_alone("unreadable")
        finally:
            readable()
        broken = self.tmp / "image.crt"
        broken.write_text("not a certificate")
        with mock.patch.object(sbkeys, "IMAGE_CERTIFICATE", broken):
            self.left_alone("unreadable")
        with mock.patch.object(sbkeys, "RELEASE_CERTIFICATES", self.tmp / "nowhere"):
            self.left_alone("unreadable")                   # without any of them nothing can be said either
        self.assertEqual(self.may(), (True, False))         # the image's own certificate isn't there at all: fine

    def test_no_answer_about_the_efi_partition_is_not_the_same_as_none(self):
        """The program as the service runs it, with a bootctl that answers like the real one."""
        self.program("EFI/systemd/systemd-bootx64.efi", self.other)
        self.assertEqual(self.may(), (False, True))         # an earlier note
        ours = der(SIGNERS / "0.3.0.crt")
        none = "Couldn't find EFI system partition. It is recommended to mount it to /boot/ or /efi/.\nAlternatively, use --esp-path= to specify path to mount point."
        done = lambda code, out="", err="": mock.Mock(return_value=subprocess.CompletedProcess(["bootctl"], code, out, err))  # noqa: E731
        for name, run in (("time", mock.Mock(side_effect=subprocess.TimeoutExpired("bootctl", 30))), ("missing", mock.Mock(side_effect=FileNotFoundError(2, "No such file", "bootctl"))),
                          ("failure", done(1, "", "Failed to determine ESP location: Input/output error")), ("killed", done(-9)), ("nothing said", done(0))):
            with mock.patch.object(sbkeys.subprocess, "run", run):
                self.assertFalse(sbkeys.may_update_start_program(state=self.state), name)
                self.assertEqual(self.state.read_text(), "unreadable\n", name)
                self.assertIn("can't be read", sbkeys.refresh_running_system(self.new_keys())["errors"][0], name)
        with mock.patch.object(sbkeys.subprocess, "run", done(1, "", none)):
            self.assertFalse(sbkeys.may_update_start_program(state=self.state))      # nothing there to update
            self.assertEqual(self.state.read_text(), "unreadable\n")       # and nothing new about what was noted before
            self.state.unlink()
            self.assertFalse(sbkeys.may_update_start_program(state=self.state))
            self.assertFalse(self.state.exists())
            self.assertEqual(sbkeys.refresh_running_system(self.new_keys())["errors"], ["no ESP found"])
        with mock.patch.object(sbkeys.subprocess, "run", done(0, f"{self.esp}\n")):
            self.assertFalse(sbkeys.may_update_start_program(state=self.state))
            self.assertEqual(self.state.read_text(), "other-system\n")
            self.program("EFI/systemd/systemd-bootx64.efi", ours)
            self.assertTrue(sbkeys.may_update_start_program(state=self.state))
            self.assertFalse(self.state.exists())

    def test_none_is_not_believed_when_this_start_came_from_an_efi_partition(self):
        """bootctl gives the same answer for a partition that is there and not mounted."""
        self.state = self.tmp / "state" / "start-program"
        none = subprocess.CompletedProcess(["bootctl"], 1, "", "Couldn't find EFI system partition. It is recommended to mount it to /boot/ or /efi/.")
        with mock.patch.object(sbkeys.subprocess, "run", return_value=none):
            for name in ("LoaderDevicePartUUID", "StubDevicePartUUID"):
                variable = self.efivars / f"{name}-{sbkeys.disk_protection.LOADER_GUID}"
                variable.write_bytes(b"\6\0\0\0" + "11111111-2222-3333-4444-555555555555\0".encode("utf-16-le"))
                self.assertFalse(sbkeys.may_update_start_program(state=self.state))
                self.assertEqual(self.state.read_text(), "unreadable\n", name)
                self.assertIn("not mounted", sbkeys.refresh_running_system(self.new_keys())["errors"][0])
                variable.unlink()
                self.state.unlink()
            self.assertEqual(sbkeys.refresh_running_system(self.new_keys())["errors"], ["no ESP found"])

    def test_the_update_service_asks_first(self):
        drop_in = ROOT / "mkosi.extra/usr/lib/systemd/system/systemd-boot-update.service.d/10-own-start-program.conf"
        self.assertIn("ExecCondition=/usr/bin/python3 /usr/lib/appmage/appmage_secureboot_keys.py", drop_in.read_text())


class SecureBootKeysRefreshTest(_EspFixture):
    # --- the old auto folder ------------------------------------------------------------
    def test_release_auto_with_our_signing_cert_is_removed_and_new_keys_installed(self):
        # Release: the old auto held the signing (leaf) certificate; the new files carry the root.
        auto = self.old_auto(self.leaf)
        source = self.new_keys(self.root)
        report = sbkeys.refresh(self.esp, source)
        self.assertFalse(auto.exists(), report)
        self.assertEqual(report["removedAuto"], [str(auto)])
        dest = self.esp / "loader/keys" / sbkeys.ENROLL_NAME
        for name in sbkeys.ENROLL_FILES:
            self.assertEqual((dest / name).read_bytes(), (source / name).read_bytes())
        self.assertEqual(report["keys"], "installed")
        self.assertEqual(report["errors"], [])

    def test_old_folder_name_is_removed_so_the_menu_has_one_enroll_entry(self):
        # The folder was renamed before 0.3.0 shipped; systemd-boot lists every folder.
        legacy = self.esp / "loader/keys/AppMageOS-and-Microsoft"
        shutil.copytree(self.new_keys(self.root), legacy)
        report = sbkeys.refresh(self.esp, self.new_keys(self.root))
        self.assertFalse(legacy.exists(), report)
        self.assertEqual(sorted(p.name for p in (self.esp / "loader/keys").iterdir()), [sbkeys.ENROLL_NAME])

    def test_dev_auto_with_the_same_cert_is_removed(self):
        auto = self.old_auto(self.root)
        sbkeys.refresh(self.esp, self.new_keys(self.root))
        self.assertFalse(auto.exists())

    def test_auto_on_xbootldr_is_removed_too(self):
        xbootldr = self.tmp / "xbootldr"
        auto = self.old_auto(self.leaf, root=xbootldr)
        report = sbkeys.refresh(self.esp, self.new_keys(), extra_roots=[xbootldr])
        self.assertFalse(auto.exists(), report)

    def test_the_esps_existing_new_folder_identifies_our_key_without_a_source(self):
        dest = self.esp / "loader/keys" / sbkeys.ENROLL_NAME
        shutil.copytree(self.new_keys(), dest)
        auto = self.old_auto(self.leaf)
        report = sbkeys.refresh(self.esp, None)
        self.assertFalse(auto.exists(), report)
        self.assertEqual(report["keys"], "no-source")

    def test_a_folder_with_someone_elses_cert_is_kept(self):
        auto = self.old_auto(self.other)
        report = sbkeys.refresh(self.esp, self.new_keys())
        self.assertTrue((auto / "PK.auth").is_file())
        self.assertEqual(report["removedAuto"], [])
        self.assertIn("not AppMageOS", report["keptAuto"][0]["reason"])

    def test_a_folder_mixing_our_cert_with_another_is_kept(self):
        auto = self.old_auto(self.leaf)
        (auto / "db.auth").write_bytes(auth_file([(X509, ZERO, self.leaf), (X509, ZERO, self.other)]))
        sbkeys.refresh(self.esp, self.new_keys())
        self.assertTrue(auto.is_dir())

    def test_a_folder_with_microsoft_entries_or_hashes_or_other_files_is_kept(self):
        cases = (
            {"owner": sbkeys.MICROSOFT_OWNER},
            {"extra": {"dbx.auth": auth_file([(SHA256, ZERO, b"\x11" * 32)])}},
            {"extra": {"notes.txt": b"mine"}},
            {"extra": {"broken.auth": b"not an auth file"}},
        )
        for case in cases:
            with self.subTest(case=case):
                shutil.rmtree(self.esp / "loader/keys", ignore_errors=True)
                auto = self.old_auto(self.leaf, **case)
                sbkeys.refresh(self.esp, self.new_keys())
                self.assertTrue(auto.is_dir())

    def test_nothing_is_removed_without_a_certificate_of_ours_to_compare(self):
        auto = self.old_auto(self.leaf)
        report = sbkeys.refresh(self.esp, None)
        self.assertTrue(auto.is_dir())
        self.assertIn("no AppMageOS certificate", report["keptAuto"][0]["reason"])

    # --- the new folder -----------------------------------------------------------------
    def test_a_stale_new_folder_is_replaced_whole(self):
        dest = self.esp / "loader/keys" / sbkeys.ENROLL_NAME
        dest.mkdir(parents=True)
        (dest / "PK.auth").write_bytes(b"stale")
        (dest / "leftover.auth").write_bytes(b"stale")
        source = self.new_keys()
        self.assertEqual(sbkeys.install_keys(self.esp, source), "installed")
        self.assertEqual(sorted(p.name for p in dest.iterdir()), sorted(sbkeys.ENROLL_FILES))
        self.assertEqual(sbkeys.install_keys(self.esp, source), "unchanged")
        self.assertFalse((self.esp / "loader/keys" / f".{sbkeys.ENROLL_NAME}.new").exists())

    # --- loader.conf --------------------------------------------------------------------
    def test_loader_conf_gets_manual_and_keeps_every_other_line(self):
        self.assertEqual(sbkeys.ensure_enroll_manual(self.conf), "added")
        self.assertEqual(self.conf.read_text(),
                         "#timeout 3\ntimeout 5\ndefault @saved\neditor no\nsecure-boot-enroll manual\n")
        self.assertEqual(sbkeys.ensure_enroll_manual(self.conf), "unchanged")

    def test_an_automatic_enroll_setting_becomes_manual_in_place(self):
        for value in ("if-safe", "force", ""):
            with self.subTest(value=value):
                self.conf.write_text(f"timeout 5\nsecure-boot-enroll {value}\neditor no\n")
                self.assertEqual(sbkeys.ensure_enroll_manual(self.conf), "replaced")
                self.assertEqual(self.conf.read_text(), "timeout 5\nsecure-boot-enroll manual\neditor no\n")

    def test_manual_or_off_is_left_alone(self):
        for value in ("manual", "off"):
            with self.subTest(value=value):
                text = f"timeout 5\nsecure-boot-enroll {value}\n"
                self.conf.write_text(text)
                self.assertEqual(sbkeys.ensure_enroll_manual(self.conf), "unchanged")
                self.assertEqual(self.conf.read_text(), text)


def load_installer():
    from tests.test_install_time_home import INSTALLER
    return INSTALLER


class InstallerReinstallRefreshTest(_EspFixture):
    """The installer's reinstall boot-image refresh brings the old disk's ESP up to date."""

    def test_refresh_boot_images_replaces_the_old_auto_folder(self):
        installer = load_installer()
        source_esp = self.tmp / "medium-esp"
        (source_esp / "EFI/Linux").mkdir(parents=True)
        (source_esp / "EFI/Linux/appmageos-0.3.1-abc.efi").write_text("uki")
        shutil.copytree(self.new_keys(self.root), source_esp / "loader/keys" / sbkeys.ENROLL_NAME)
        auto = self.old_auto(self.leaf)
        installer.refresh_boot_images(source_esp, self.esp)
        self.assertFalse(auto.exists())
        self.assertTrue((self.esp / "loader/keys" / sbkeys.ENROLL_NAME / "db.auth").is_file())
        self.assertIn("secure-boot-enroll manual", self.conf.read_text())


class UpdateEngineRefreshTest(unittest.TestCase):
    """The first good boot of a new release refreshes the enrollment files; a reverted one does not."""

    def engine(self, state, running, target):
        sys.modules.setdefault("dbus", mock.MagicMock())
        from appmage_dbus_server import system_update
        ops = system_update.SystemUpdateOperations.__new__(system_update.SystemUpdateOperations)
        ops.service = mock.MagicMock()
        ops.service.sender_uid.return_value = 0
        txn = {"state": state, "targetVersion": target, "releaseSequence": 3}
        ops._txn = lambda: txn
        ops._set_txn = lambda **changes: txn.update(changes) or txn
        ops._history_append = lambda entry: None
        ops._running_version = lambda: running
        return system_update, ops

    def test_success_refreshes_the_secure_boot_keys(self):
        _module, ops = self.engine("TRIAL_BOOT", "0.3.1", "0.3.1")
        with mock.patch.object(sbkeys, "refresh_running_system",
                               return_value={"removedAuto": ["/efi/loader/keys/auto"], "errors": []}) as refresh:
            out = json.loads(ops.mark_boot_result(":1.5"))
        self.assertEqual(out["state"], "SUCCESS")
        refresh.assert_called_once_with()

    def test_a_refresh_failure_never_fails_the_update(self):
        _module, ops = self.engine("TRIAL_BOOT", "0.3.1", "0.3.1")
        with mock.patch.object(sbkeys, "refresh_running_system", side_effect=RuntimeError("no ESP")):
            out = json.loads(ops.mark_boot_result(":1.5"))
        self.assertEqual(out["state"], "SUCCESS")

    def test_a_reverted_boot_leaves_the_esp_alone(self):
        _module, ops = self.engine("TRIAL_BOOT", "0.3.0", "0.3.1")
        with mock.patch.object(sbkeys, "refresh_running_system") as refresh:
            json.loads(ops.mark_boot_result(":1.5"))
        refresh.assert_not_called()


class FinalizeRefreshTest(unittest.TestCase):
    """The finalize step refreshes the enrollment files after the UKI is committed, best effort."""

    def load(self):
        path = LIB / "appmage-os-update-finalize"
        loader = importlib.machinery.SourceFileLoader("appmage_os_update_finalize", str(path))
        spec = importlib.util.spec_from_loader(loader.name, loader)
        module = importlib.util.module_from_spec(spec)
        loader.exec_module(module)
        return module, path.read_text()

    def test_main_refreshes_after_the_uki_and_before_reporting(self):
        module, text = self.load()
        main = text[text.index("def main():"):text.index("def refresh_secure_boot_keys")]
        self.assertLess(main.index("os.replace(tmp_uki, final_uki)"), main.index("refresh_secure_boot_keys()"))
        self.assertLess(main.index("refresh_secure_boot_keys()"), main.index("report(True"))
        with mock.patch.object(sbkeys, "refresh_running_system", return_value={"removedAuto": []}) as refresh:
            self.assertEqual(module.refresh_secure_boot_keys(), {"removedAuto": []})
        refresh.assert_called_once_with()
        with mock.patch.object(sbkeys, "refresh_running_system", side_effect=OSError("read-only")):
            self.assertEqual(module.refresh_secure_boot_keys()["errors"], ["read-only"])


if __name__ == "__main__":
    unittest.main()
