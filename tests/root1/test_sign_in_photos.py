"""Photos on the sign-in screen: one's own only, small and whole, and gone with the account."""
import fcntl
import os
import pathlib
import stat
import struct
import sys
import tempfile
import unittest
import zlib
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "mkosi.extra/usr/lib/appmage"), str(ROOT / "tests/root1")]
import dbus_isolation  # noqa: E402
from root1_call import Root  # noqa: E402

from appmage_dbus_server import account_runtime, authorization, login_screen, sign_in_photos  # noqa: E402

PATCHES = []


def setUpModule(): dbus_isolation.isolate(PATCHES, dbus_isolation.fake_dbus_module())


def tearDownModule(): dbus_isolation.restore(PATCHES)


def png(width=256, height=256, extra=0):
    def chunk(kind, data): return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", b"x" * (64 + extra)) + chunk(b"IEND", b""))


class Handed:
    def __init__(self, data, seals=login_screen.SEALS):
        self.fd = os.memfd_create("photo", os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING)
        os.write(self.fd, data)
        if seals:
            fcntl.fcntl(self.fd, fcntl.F_ADD_SEALS, seals)

    def take(self): return self.fd


class Photos(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.photos = pathlib.Path(folder.name) / "photos"

    def call(self, name, argument, root):
        ops = sign_in_photos.SignInPhotoOperations(mock.Mock(sender_uid=root.sender_uid), self.photos, (os.getuid(), os.getgid()))
        return root.call(name, ops.set if name == "SignInPhotoSet" else ops.remove, argument)

    def refused(self, error, name, argument, root):
        with self.assertRaises((sign_in_photos.dbus.exceptions.DBusException, login_screen.dbus.exceptions.DBusException,
                                authorization.dbus.exceptions.DBusException)) as caught:
            self.call(name, argument, root)
        self.assertEqual(caught.exception.get_dbus_name(), f"org.appmage.Root1.Error.{error}")

    def names(self): return sorted(os.listdir(self.photos)) if self.photos.exists() else []

    def test_a_person_sets_and_takes_away_their_own(self):
        person = Root(admin=False, uid=1001)
        self.call("SignInPhotoSet", Handed(png()), person)
        saved = self.photos / "1001.png"
        self.assertEqual(saved.read_bytes(), png())
        self.assertEqual((stat.S_IMODE(saved.stat().st_mode), stat.S_IMODE(self.photos.stat().st_mode)), (0o644, 0o755))
        self.call("SignInPhotoRemove", "", person)
        self.call("SignInPhotoRemove", "1001", person)  # none there is fine
        self.assertEqual(self.names(), [])

    def test_a_folder_left_closed_is_opened_again(self):
        self.photos.mkdir(mode=0o700)
        self.call("SignInPhotoSet", Handed(png()), Root(admin=False))
        self.assertEqual(stat.S_IMODE(self.photos.stat().st_mode), 0o755)

    def test_somebody_elses_is_only_taken_away_and_only_by_an_administrator(self):
        self.call("SignInPhotoSet", Handed(png()), Root(admin=False, uid=1001))
        for who, root in {"another person": Root(admin=False, uid=1002, window=True), "no approval": Root(uid=1000),
                          "not the agent": Root(uid=1000, window=True, agent=False)}.items():
            with self.subTest(who):
                self.refused("NotAuthorized", "SignInPhotoRemove", "1001", root)
        self.assertEqual(self.names(), ["1001.png"])
        self.call("SignInPhotoRemove", "1001", Root(uid=1000, window=True))
        self.assertEqual(self.names(), [])

    def test_only_the_session_agent_and_only_a_person(self):
        self.refused("NotAuthorized", "SignInPhotoSet", Handed(png()), Root(agent=False))
        self.refused("InvalidArgument", "SignInPhotoSet", Handed(png()), Root(uid=953))
        self.assertEqual(self.names(), [])

    def test_a_broken_large_or_other_file_is_refused_and_the_old_photo_stays(self):
        person = Root(admin=False)
        whole = png()
        self.call("SignInPhotoSet", Handed(whole), person)
        for name, picture in {
                "too many bytes": Handed(png(extra=sign_in_photos.MAX_BYTES)), "too wide": Handed(png(width=513)),
                "too high": Handed(png(height=1 << 31)), "no width": Handed(png(width=0)), "cut off": Handed(whole[:-20]),
                "header only": Handed(whole[:20]), "a JPEG": Handed(b"\xff\xd8\xff" + whole), "a page": Handed(b"<html>" * 20),
                "empty": Handed(b""), "not sealed": Handed(whole, seals=0)}.items():
            with self.subTest(name):
                self.refused("InvalidArgument", "SignInPhotoSet", picture, person)
        self.assertEqual((self.photos / "1000.png").read_bytes(), whole)

    def test_a_path_is_not_an_account(self):
        for whose in ("../1001", "1001.png", "-1", "\u0663", "1" * 11):
            self.refused("InvalidArgument", "SignInPhotoRemove", whose, Root(window=True))

    def test_the_photo_goes_with_the_account(self):
        for uid in (1001, 1002):
            self.call("SignInPhotoSet", Handed(png()), Root(admin=False, uid=uid))
        run = self.photos.parent / "run"
        run.mkdir()
        with mock.patch.object(sign_in_photos, "FOLDER", self.photos), mock.patch.object(account_runtime, "RUN", run), \
                mock.patch.object(account_runtime, "detach_runtime"):
            account_runtime.forget(1001)
        self.assertEqual(self.names(), ["1002.png"])


if __name__ == "__main__":
    unittest.main()
