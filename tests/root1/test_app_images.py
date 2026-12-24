"""Root1 MountAppImage / UnmountAppImage: typed, path-free, fs-verity measured.

The kernel tests (enable verity, write refused, measure) need a file system with fs-verity
(btrfs, or ext4 with the verity feature); they skip elsewhere. Run this file on the dev VM
(`/var/lib/appmage` is btrfs there) to exercise them: APPMAGE_VERITY_TEST_DIR picks the folder.
"""
from __future__ import annotations

import base64
import hashlib
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4
import fcntl
import json
import os
import pathlib
import stat
import struct
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import app_images, signed_artifacts  # noqa: E402
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from root1_call import Root  # noqa: E402

DIGEST = "ab" * 32


def erofs_bytes(size=8192):
    data = bytearray(size)
    data[1024:1028] = (0xE0F5E1E2).to_bytes(4, "little")
    return bytes(data)


class Publisher:
    """A throwaway ed25519 key that signs package descriptions as creations/AppImage.js does."""

    def __init__(self, folder):
        self.key = pathlib.Path(folder) / f"{uuid4().hex}.pem"
        subprocess.run(["openssl", "genpkey", "-algorithm", "ed25519", "-out", self.key], check=True, capture_output=True)
        der = subprocess.run(["openssl", "pkey", "-in", self.key, "-pubout", "-outform", "DER"], check=True, capture_output=True).stdout
        self.name = {"key": base64.b64encode(der[-32:]).decode(), "keyId": hashlib.sha256(der[-32:]).hexdigest()[:32]}

    def envelope(self, body):
        body = {**body, "publisher": self.name}
        text = self.key.with_suffix(".txt")
        text.write_bytes(signed_artifacts.PACKAGE_CONTEXT + signed_artifacts.canonical(body).encode())
        signature = subprocess.run(["openssl", "pkeyutl", "-sign", "-inkey", self.key, "-rawin", "-in", text], check=True, capture_output=True).stdout
        return {"body": body, "signature": base64.b64encode(signature).decode()}


def enable_verity(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        fcntl.ioctl(fd, 0x40806685, struct.pack("<IIIIQIIQ88x", 1, 1, 4096, 0, 0, 0, 0, 0))
    finally:
        os.close(fd)


def verity_supported(directory):
    probe = os.path.join(directory, ".verity-probe")
    with open(probe, "wb") as handle:
        handle.write(b"x")
    try:
        enable_verity(probe)
        return True
    except OSError:
        return False
    finally:
        os.unlink(probe)


class Log:
    def __init__(self):
        self.events = []

    def event(self, *args, **kwargs):
        self.events.append((args, kwargs))


class FakeService:
    def __init__(self, uid):
        self.uid = uid
        self.root = Root(admin=False, uid=uid)
        self.log = Log()

    def sender_uid(self, sender):
        return self.uid


class Base(unittest.TestCase):
    directory = None

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir=self.directory)
        base = pathlib.Path(self.tmp.name)
        self.uid = os.getuid()
        self.store_root = base / "data" / "appmage" / "apps"
        self.saved = {name: getattr(app_images, name) for name in ("RUN", "ROOT_UID", "store_roots", "is_mounted", "mount_fd", "measure_verity", "user_gid")}
        app_images.RUN = str(base / "run")
        app_images.ROOT_UID = self.uid
        app_images.store_roots = lambda uid: [str(self.store_root)]
        app_images.user_gid = lambda uid: os.getgid()
        self.mounted = {}
        app_images.is_mounted = lambda target: target in self.mounted

        def fake_mount(fd, target):
            info = os.fstat(fd)
            self.mounted[target] = (info.st_dev, info.st_ino, os.readlink(f"/proc/self/fd/{fd}"))

        app_images.mount_fd = fake_mount
        self.service = FakeService(self.uid)
        self.ops = app_images.AppImageOperations(self.service)

    def tearDown(self):
        for name, value in self.saved.items():
            setattr(app_images, name, value)
        self.tmp.cleanup()

    def image(self, app_id="local.me.Water", slot=1, data=None):
        folder = self.store_root / app_id / "versions" / str(slot)
        folder.mkdir(parents=True, exist_ok=True)
        path = folder / "image.erofs"
        data = data if data is not None else erofs_bytes()
        path.write_bytes(data)
        self.describe(path, app_id=app_id, data=data)
        return path

    def describe(self, path, app_id="local.me.Water", digest=DIGEST, data=None, publisher=None, **changes):
        """Write the package description beside an image; without a publisher it is an unsigned one."""
        data = path.read_bytes() if data is None else data
        body = {"format": 1, "id": app_id, "kind": "app", "publisher": None, "files": [], **changes,
                "image": {"sha256": hashlib.sha256(data).hexdigest(), "size": len(data), "verityDigest": digest}}
        envelope = publisher.envelope(body) if publisher else {"body": body, "signature": None}
        path.with_name("package.json").write_text(json.dumps(envelope))
        return envelope

    def mount(self, **payload):
        return json.loads(self.service.root.call("MountAppImage", self.ops.mount, json.dumps(payload)))


class AppImageTests(Base):
    """Path and payload checks; verity measured by a stand-in (host file systems lack it)."""

    def setUp(self):
        super().setUp()
        self.digests = {}
        app_images.measure_verity = lambda fd: self.digests.get(os.fstat(fd).st_ino)

    def verity(self, path, digest=DIGEST):
        self.digests[os.stat(path).st_ino] = digest

    def test_mounts_the_measured_inode_read_only_nodev_nosuid(self):
        path = self.image()
        self.verity(path)
        result = self.mount(id="local.me.Water", slot=1, verityDigest=DIGEST)
        self.assertTrue(result["ok"], result)
        target = os.path.join(app_images.RUN, str(self.uid), "local.me.Water@1")
        self.assertEqual(target, result["path"])
        info = os.stat(path)
        self.assertEqual((info.st_dev, info.st_ino, str(path)), self.mounted[target], "the open, measured descriptor is the mount source")
        self.assertEqual({"dev": info.st_dev, "ino": info.st_ino}, result["inode"])
        self.assertEqual("ro,nodev,nosuid", result["options"])
        self.assertEqual(0o750, stat.S_IMODE(os.stat(os.path.dirname(target)).st_mode))
        self.assertEqual([("org.appmage.apps.mount", True)], self.service.root.asked)
        self.assertTrue(self.mount(id="local.me.Water", slot=1, verityDigest=DIGEST)["alreadyMounted"])

    def test_mounts_what_the_signed_description_names(self):
        path = self.image()
        self.verity(path)
        publisher = Publisher(self.tmp.name)
        self.describe(path, publisher=publisher)
        self.assertTrue(self.mount(id="local.me.Water", slot=1, verityDigest=DIGEST)["ok"])
        self.assertTrue(self.service.log.events[-1][1]["signed"])

    def test_refuses_an_image_its_description_does_not_name(self):
        path = self.image()
        other = "cd" * 32
        self.verity(path, other)
        publisher = Publisher(self.tmp.name)
        record = path.with_name("package.json")
        request = dict(id="local.me.Water", slot=1, verityDigest=other)
        # The caller's digest is the measured one; the signed one is another.
        envelope = self.describe(path, publisher=publisher)
        self.assertEqual("DIGEST_MISMATCH", self.mount(**request)["code"])
        # The description was changed to the measured digest after signing.
        envelope["body"]["image"]["verityDigest"] = other
        record.write_text(json.dumps(envelope))
        self.assertEqual("BAD_SIGNATURE", self.mount(**request)["code"])
        record.write_text(json.dumps({**envelope, "signature": None}))
        self.assertEqual("BAD_SIGNATURE", self.mount(**request)["code"])
        # Signed, for another app.
        self.describe(path, app_id="local.me.Fire", digest=other, publisher=publisher)
        self.assertEqual("BAD_SIGNATURE", self.mount(**request)["code"])
        record.write_text("[]")
        self.assertEqual("BAD_SIGNATURE", self.mount(**request)["code"])
        record.unlink()
        self.assertFalse(self.mount(**request)["ok"])
        self.assertFalse(self.mounted)
        self.describe(path, digest=other, publisher=publisher)
        self.assertTrue(self.mount(**request)["ok"])

    def test_restart_reuses_only_the_same_measured_mount(self):
        path = self.image()
        self.verity(path)
        request = dict(id="local.me.Water", slot=1, verityDigest=DIGEST)
        self.assertTrue(self.mount(**request)["ok"])
        self.ops = app_images.AppImageOperations(self.service)
        self.assertTrue(self.mount(**request)["alreadyMounted"])
        path.rename(path.with_suffix(".retained"))
        path.write_bytes(erofs_bytes())
        self.verity(path)
        self.assertEqual(self.mount(**request)["code"], "BUSY")

    def test_device_publication_only_from_own_sealed_stage(self):
        store = app_images.app_content
        root = pathlib.Path(self.tmp.name) / "device"
        root.mkdir(mode=0o700)
        self.enterContext(patch.object(store, "ROOT", root))
        self.enterContext(patch.object(store, "ROOT_UID", self.uid))
        self.enterContext(patch.object(app_images, "_seal_image",
                                      side_effect=lambda fd: self.digests.update({os.fstat(fd).st_ino: DIGEST})))
        account = SimpleNamespace(identity=uuid4(), uid=self.uid)
        current = self.enterContext(patch.object(app_images, "active_account", return_value=account))
        data = erofs_bytes()
        payload = dict(id="local.me.Water", slot=1, verityDigest=DIGEST, operation="publish",
                       sha256=hashlib.sha256(data).hexdigest(), size=len(data), generation=uuid4().hex)

        def request(**changes):
            return app_images.content_request(json.dumps({**payload, **changes}), account)

        def change(**changes):
            return json.loads(app_images.change_content(account, *request(**changes), None))

        for bad in [dict(uid=self.uid), dict(path="/tmp"), dict(operation="lookup"), dict(slot=True),
                    dict(generation="bad"), dict(size=False), dict(size=2**32), dict(id="local.me.Water\n")]:
            with self.assertRaises(app_images.Refused):
                request(**bad)
        self.image()
        with self.assertRaises(app_images.Refused):
            change()
        image = self.image(slot="1.installing")
        with self.assertRaises(app_images.Refused):
            change()
        self.verity(image)
        with self.assertRaises(app_images.Refused) as unsigned:
            change()
        self.assertEqual("BAD_SIGNATURE", unsigned.exception.code)
        publisher = Publisher(self.tmp.name)
        self.describe(image, data=b"another image", publisher=publisher)
        with self.assertRaises(app_images.Refused):
            change()
        self.assertFalse(list(root.rglob("payload")))
        self.describe(image, publisher=publisher)
        self.assertTrue(change()["ok"])
        self.assertTrue(change()["ok"])
        self.assertTrue(change(operation="verify")["ok"])
        self.service.bus = None
        source = self.ops.update_source(json.dumps({**payload, "operation": "verify"}), ":1.5")
        with os.fdopen(source.take(), "rb") as stream:
            self.assertEqual(stream.read(), data)
            with self.assertRaises(OSError):
                os.write(stream.fileno(), b"x")
        image.unlink()
        with self.assertRaises(app_images.Refused):
            change()
        with self.assertRaises(PermissionError):
            change(operation="retire", generation=uuid4().hex)
        current.return_value = None
        with self.assertRaises(PermissionError):
            change(operation="retire")
        current.return_value = account
        self.assertTrue(change(operation="retire")["ok"])
        self.assertTrue(change(operation="retire")["ok"])
        self.assertFalse(list(root.rglob("payload")))

    def test_desktop_grants_bind_kind_owner_source_and_generation(self):
        store = app_images.app_content
        device = pathlib.Path(self.tmp.name) / "device"
        device.mkdir(mode=0o700)
        self.enterContext(patch.object(store, "ROOT", device))
        self.enterContext(patch.object(store, "ROOT_UID", self.uid))
        self.enterContext(patch.object(app_images, "_seal_content",
            side_effect=lambda fd: self.digests.update({os.fstat(fd).st_ino: DIGEST})))
        account = SimpleNamespace(identity=uuid4(), uid=self.uid)
        self.enterContext(patch.object(app_images, "active_account", return_value=account))
        data = b"<p>Widget</p>" * 400
        request = dict(operation="publish", id="clock", slot=1, assetKind="widget", generation=uuid4().hex,
                       size=len(data), verityDigest=DIGEST, sha256=hashlib.sha256(data).hexdigest())
        def parse(**overrides):
            return app_images.content_request(json.dumps({**request, **overrides}), account)[1]
        for bad in [dict(assetKind=None), dict(assetKind="web"), dict(assetKind="image"), dict(id="../other"),
                    dict(id="a.b"), dict(slot=True), dict(slot=2), dict(path="/home"), dict(size=262145),
                    dict(generation="bad"), dict(verityDigest="zz"*32)]:
            with self.assertRaises(app_images.Refused):
                parse(**bad)
        for kind in ["theme", "experience", "widget", "applet"]:
            self.assertEqual(parse(assetKind=kind).obj.format, "asset")
        self.assertEqual(parse(assetKind="theme", id="sky.dark").obj.size, len(data))
        grant = parse()
        def change(op, candidate=grant):
            return app_images.change_content(account, op, candidate, None)
        stage = self.store_root.parent / "store/assets" / request["generation"] / "payload"
        stage.parent.mkdir(mode=0o700, parents=True)
        stage.write_bytes(data)
        with self.assertRaises(app_images.Refused):
            change("publish")
        self.verity(stage)
        publisher = Publisher(self.tmp.name)
        listed = [["widget.html", request["sha256"], len(data)]]
        for described in [None, dict(kind="widget", files=listed), dict(kind="applet", files=listed, publisher=publisher),
                          dict(kind="widget", files=[["widget.html", "0" * 64, len(data)]], publisher=publisher)]:
            if described:
                self.describe(stage, app_id="clock", **described)
            with self.assertRaises((app_images.Refused, FileNotFoundError)):
                change("publish")
        self.assertFalse(list(device.rglob("payload")))
        self.describe(stage, app_id="clock", kind="widget", files=listed, publisher=publisher)
        alias = stage.with_name("alias")
        os.link(stage, alias)
        with self.assertRaises(app_images.Refused):
            change("publish")
        alias.unlink()
        change("publish")
        with self.assertRaises(FileNotFoundError):
            change("verify", parse(assetKind="applet"))
        second = parse(generation=uuid4().hex)
        with self.assertRaises(app_images.Refused):
            change("publish", second)
        with app_images.approved_image(account, grant, None) as fd:
            self.assertEqual(os.read(fd, len(data)), data)
            change("retire")
            self.assertEqual(os.pread(fd, len(data), 0), data)
        self.assertFalse(list(device.rglob("payload")))

    def test_content_requires_authenticated_session_before_parsing(self):
        self.service.bus = None
        with patch.object(app_images, "active_account", return_value=None):
            replies = []
            self.service.root.call("AppImageContent", lambda payload, sender: self.ops.content(payload, sender, replies.append), "{}")
            self.assertEqual([("org.appmage.apps.content", True)], self.service.root.asked)
            with self.assertRaises(Exception):
                Root(agent=False).call("AppImageContent", self.fail, "{}")
        self.assertEqual("NO_ACCOUNT", json.loads(replies[0])["code"])

    def test_unqualified_service_keeps_private_installs(self):
        self.service.bus = None
        payload = dict(id="local.me.Water", slot=1, verityDigest=DIGEST, operation="publish",
                       sha256="1"*64, size=8192, generation=uuid4().hex)
        with patch.object(app_images, "active_account", return_value=SimpleNamespace(identity=uuid4())), \
                patch.object(app_images.shared_app_storage, 'enabled', return_value={'store': False}):
            replies = []
            self.ops.content(json.dumps(payload), ":1.5", replies.append)
        self.assertEqual("PRIVATE_ONLY", json.loads(replies[0])["code"])

    def test_rejects_fifo_without_opening_it_for_read(self):
        image = self.image()
        image.unlink()
        os.mkfifo(image)
        with self.assertRaises(app_images.Refused):
            app_images.open_no_follow(str(image))

    def test_device_grant_is_private_and_running_mount_keeps_lease(self):
        store = app_images.app_content
        root = pathlib.Path(self.tmp.name) / "device"
        root.mkdir(mode=0o700)
        self.enterContext(patch.object(store, "ROOT", root))
        self.enterContext(patch.object(store, "ROOT_UID", self.uid))
        self.enterContext(patch.object(app_images, "_seal_image",
                                      side_effect=lambda fd: self.digests.update({os.fstat(fd).st_ino: DIGEST})))
        account = SimpleNamespace(identity=uuid4(), uid=self.uid)
        current = self.enterContext(patch.object(app_images, "active_account", return_value=account))
        data = erofs_bytes()
        obj = store.Object("erofs", hashlib.sha256(data).hexdigest(), len(data))
        grant = store.Grant("store", "local.me.Water", 1,
                            store.Binding(account.identity, uuid4(), uuid4()), obj, DIGEST)
        request = dict(id=grant.app_id, slot=1, verityDigest=DIGEST)
        app_images.publish_store_image(grant, authorize=lambda item: item == grant, blocks=lambda: [data])
        current.return_value = SimpleNamespace(identity=uuid4())
        self.assertEqual(self.mount(**request)["code"], "NOT_FOUND")
        current.return_value = account
        self.assertEqual(self.mount(**{**request, "slot": 2})["code"], "NOT_FOUND")
        self.assertEqual(self.mount(**{**request, "verityDigest": "11"*32})["code"], "DIGEST_MISMATCH")
        self.assertFalse(self.mounted)
        current.side_effect = [account, SimpleNamespace(identity=uuid4(), uid=self.uid)]
        self.assertEqual(self.mount(**request)["code"], "NOT_FOUND")
        self.assertFalse(self.mounted)
        current.side_effect = None
        result = self.mount(**request)
        self.assertTrue(result["ok"], result)
        self.assertNotIn("inode", result)
        payload, = root.rglob("payload")
        self.assertEqual(self.mounted[result["path"]][1], payload.stat().st_ino)
        self.assertTrue(self.mount(**request)["alreadyMounted"])
        current.return_value = None
        self.assertEqual(self.mount(**request)["code"], "NOT_FOUND")
        current.return_value = account
        store.retire(grant, authorize=lambda item: item == grant)
        self.assertEqual(self.mount(**request)["code"], "NOT_FOUND")
        self.assertTrue(payload.exists())
        self.mounted.clear()
        self.ops.unmount(json.dumps(dict(id=grant.app_id, slot=1)), ":1.5")
        self.assertFalse(payload.exists())

    def test_refuses_a_digest_mismatch_and_a_file_without_verity(self):
        path = self.image()
        self.verity(path, "cd" * 32)
        self.assertEqual("DIGEST_MISMATCH", self.mount(id="local.me.Water", slot=1, verityDigest=DIGEST)["code"])
        self.image(slot=2)
        self.assertEqual("NO_VERITY", self.mount(id="local.me.Water", slot=2, verityDigest=DIGEST)["code"])
        self.assertEqual({}, self.mounted)

    def test_refuses_paths_outside_the_store_and_symbolic_links(self):
        outside = pathlib.Path(self.tmp.name) / "elsewhere"
        outside.mkdir()
        (outside / "image.erofs").write_bytes(erofs_bytes())
        self.verity(outside / "image.erofs")
        versions = self.store_root / "local.me.Evil" / "versions"
        versions.mkdir(parents=True)
        os.symlink(outside, versions / "1")
        self.assertEqual("NOT_ALLOWED", self.mount(id="local.me.Evil", slot=1, verityDigest=DIGEST)["code"])
        folder = self.store_root / "local.me.Link" / "versions" / "1"
        folder.mkdir(parents=True)
        os.symlink(outside / "image.erofs", folder / "image.erofs")
        self.assertEqual("NOT_ALLOWED", self.mount(id="local.me.Link", slot=1, verityDigest=DIGEST)["code"])
        for payload in ({"id": "../../etc", "slot": 1, "verityDigest": DIGEST}, {"id": "local.me.Water/../x", "slot": 1, "verityDigest": DIGEST},
                        {"id": "local.me.Water", "slot": "1/../2", "verityDigest": DIGEST}, {"id": "org.appmage.Files", "slot": 1, "verityDigest": DIGEST},
                        {"id": "local.me.Water", "slot": 1, "verityDigest": "not-a-digest"}, {"id": "local.me.Water", "slot": 1},
                        {"id": "local.me.Water", "slot": 1, "verityDigest": DIGEST, "path": "/etc/shadow"}):
            result = self.mount(**payload)
            self.assertFalse(result["ok"], payload)
        self.assertEqual({}, self.mounted)

    def test_refuses_what_is_not_erofs_or_not_the_callers(self):
        self.verity(self.image(data=b"x" * 8192))
        self.assertEqual("NOT_ALLOWED", self.mount(id="local.me.Water", slot=1, verityDigest=DIGEST)["code"])
        self.verity(self.image(slot=2))
        self.service.uid = self.uid + 1
        self.assertEqual("NOT_ALLOWED", self.mount(id="local.me.Water", slot=2, verityDigest=DIGEST)["code"])
        self.assertEqual({}, self.mounted)

    def test_root_is_refused_and_unmount_takes_only_id_and_slot(self):
        self.verity(self.image())
        self.mount(id="local.me.Water", slot=1, verityDigest=DIGEST)
        calls = []

        class Done:
            returncode = 0
            stdout = stderr = ""

        saved = app_images.subprocess.run
        app_images.subprocess.run = lambda argv, **kw: calls.append(argv) or Done()
        try:
            result = json.loads(self.ops.unmount(json.dumps({"id": "local.me.Water", "slot": 1}), ":1.5"))
            refused = json.loads(self.ops.unmount(json.dumps({"id": "local.me.Water", "slot": 1, "forget": True}), ":1.5"))
        finally:
            app_images.subprocess.run = saved
        self.assertTrue(result["unmounted"])
        self.assertEqual([[app_images.UMOUNT, os.path.join(app_images.RUN, str(self.uid), "local.me.Water@1")]], calls)
        self.assertEqual("INVALID_INPUT", refused["code"])
        self.service.uid = 0
        self.assertEqual("NOT_ALLOWED", self.mount(id="local.me.Water", slot=1, verityDigest=DIGEST)["code"])


VERITY_DIR = os.environ.get("APPMAGE_VERITY_TEST_DIR") or tempfile.gettempdir()


@unittest.skipUnless(verity_supported(VERITY_DIR), f"no fs-verity on {VERITY_DIR}")
class KernelVerityTests(Base):
    """The real kernel: measure, refuse writes, refuse files without verity."""
    directory = VERITY_DIR

    def test_kernel_measure_matches_and_a_verity_file_cannot_be_written(self):
        path = self.image()
        unprotected = self.image(slot=2)
        enable_verity(path)
        with self.assertRaises(OSError):
            open(path, "r+b")
        fd = os.open(path, os.O_RDONLY)
        try:
            measured = app_images.measure_verity(fd)
        finally:
            os.close(fd)
        # The fs-verity digest of these exact 8192 bytes (sha256, 4 KiB, no salt) as FsVerity.js
        # computes it: the kernel must agree.
        self.assertEqual("8d5859c5c8b8e99bc9e21d3457f88fa574b66baf89f3be0e313e3449b933eedd", measured)
        self.describe(path, digest=measured)
        self.describe(unprotected, digest=measured)
        result = self.mount(id="local.me.Water", slot=1, verityDigest=measured)
        self.assertTrue(result["ok"], result)
        fd = os.open(unprotected, os.O_RDONLY)
        try:
            self.assertIsNone(app_images.measure_verity(fd))
        finally:
            os.close(fd)
        self.assertEqual("NO_VERITY", self.mount(id="local.me.Water", slot=2, verityDigest=measured)["code"])
        self.mounted.clear()
        self.assertEqual("DIGEST_MISMATCH", self.mount(id="local.me.Water", slot=1, verityDigest=DIGEST)["code"])


if __name__ == "__main__":
    unittest.main()
