import json
import pathlib
import sys
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import owner_identity; owner_identity.RESOLVER = lambda uid: None  # unit tests have no homed
import types as _types

class _FakeDBusException(Exception):
    def __init__(self, message="", name=None):
        super().__init__(message); self.name = name

sys.modules.setdefault("dbus", _types.SimpleNamespace(
    DBusException=_FakeDBusException,
    exceptions=_types.SimpleNamespace(DBusException=_FakeDBusException),
))

from appmage_dbus_server import download_manager as dm  # noqa: E402
from appmage_dbus_server.jobs import JobStore  # noqa: E402


class FakeService:
    def __init__(self):
        self.commands = []

    def authorize(self, *a, **k):
        pass

    def sender_uid(self, sender):
        return 1000

    def run_command(self, args, timeout=15):
        self.commands.append(args)
        return ""


class DownloadManagerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = pathlib.Path(self.tmp.name)
        self.store = JobStore(root=base / "jobs")
        self._dc = mock.patch.dict(dm.DESTINATION_CLASSES, {
            "system-cache": (base / "system", True),
            "internal-update-target": (base / "staging", False),
        })
        self._dc.start()
        self.svc = FakeService()
        self.mgr = dm.DownloadManagerOperations(self.svc, store=self.store)

    def tearDown(self):
        self._dc.stop()
        self.tmp.cleanup()

    def test_providers_are_introspectable(self):
        out = json.loads(self.mgr.providers(None))
        self.assertIn("http", out["providers"])
        self.assertTrue(out["providers"]["desync-blob"]["supportsSeed"])
        self.assertNotIn("internal-update-target", out["destinationClasses"])

    def test_internal_update_target_is_not_reachable_over_dbus(self):
        spec = json.dumps({
            "sources": ["https://example/x"], "artifact": "x",
            "destinationClass": "internal-update-target",
        })
        with self.assertRaises(Exception):
            self.mgr.create(spec, None)

    def test_internal_caller_may_target_a_device_path(self):
        out = json.loads(self.mgr._create({
            "provider": "desync-blob",
            "sources": ["https://example/root.caibx"],
            "artifact": "system-update/t/root.caibx",
            "destinationClass": "internal-update-target",
            "targetDevicePath": "/dev/sda4",
            "caibxUrl": "https://example/root.caibx",
            "chunkStoreUrl": "https://example/store/v1/",
        }, owner_uid=0, allow_internal=True))
        rec = self.store.get(out["jobId"])
        self.assertEqual(rec["metadata"]["destinationPath"], "/dev/sda4")
        self.assertEqual(rec["kind"], "download.desync-blob")
        self.assertTrue(any(a[:2] == ["systemctl", "start"] for a in self.svc.commands))

    def test_caller_metadata_never_overrides_the_destination(self):
        # Caller metadata used to be merged last: a D-Bus caller could name any path (or a
        # seed device / chunk cache) and the root worker would write there.
        out = json.loads(self.mgr._create({
            "provider": "http", "sources": ["https://ok/x"], "artifact": "x",
            "destinationClass": "system-cache",
            "metadata": {"destinationPath": "/etc/shadow", "seedDevice": "/dev/sda1",
                         "chunkCacheDir": "/etc", "note": "kept"},
        }, owner_uid=1000))
        md = self.store.get(out["jobId"])["metadata"]
        self.assertEqual(md["destinationPath"], str(dm.DESTINATION_CLASSES["system-cache"][0] / "x"))
        self.assertIsNone(md["seedDevice"])
        self.assertIsNone(md["chunkCacheDir"])
        self.assertEqual(md["note"], "kept")

    def test_only_an_internal_caller_sets_a_chunk_cache(self):
        spec = {"provider": "desync-blob", "sources": ["https://ok/root.caibx"], "artifact": "p/root.img",
                "destinationClass": "internal-update-target", "chunkCacheDir": "/var/lib/appmage/system-update/preview/t/chunks",
                "caibxUrl": "https://ok/root.caibx", "chunkStoreUrl": "https://ok/store/v1/"}
        out = json.loads(self.mgr._create(spec, owner_uid=0, allow_internal=True))
        self.assertEqual(self.store.get(out["jobId"])["metadata"]["chunkCacheDir"], spec["chunkCacheDir"])
        out = json.loads(self.mgr._create({**spec, "destinationClass": "system-cache"}, owner_uid=1000))
        self.assertIsNone(self.store.get(out["jobId"])["metadata"]["chunkCacheDir"])

    def test_rejects_non_http_source(self):
        with self.assertRaises(Exception):
            self.mgr._create({
                "provider": "http", "sources": ["ftp://nope/x"], "artifact": "x",
                "destinationClass": "system-cache",
            }, owner_uid=1000)

    def test_rejects_path_traversal_in_artifact(self):
        with self.assertRaises(Exception):
            self.mgr._create({
                "provider": "http", "sources": ["https://ok/x"], "artifact": "../../etc/passwd",
                "destinationClass": "system-cache",
            }, owner_uid=1000)


if __name__ == "__main__":
    unittest.main()
