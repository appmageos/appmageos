"""Generic extensions require an explicit registry record and verified image."""
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import subsystems as ext


class ExtensionRegistryTests(unittest.TestCase):
    def setUp(self):
        self.service = Mock()
        self.ops = ext.SubsystemOperations(self.service)
        self.archive = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(ext, "ARCHIVE", self.archive))
        self.base = "https://fixture.invalid/extensions"
        self.name = "linux-apps"
        self.image = "appmage-linux-apps.raw.zst"
        self.payload = "appmage-linux-apps.payload.json"
        self.data = subprocess.check_output(["zstd", "-q", "-c"], input=b"generic extension")
        self.raw = dict(file=self.image, sha256=hashlib.sha256(self.data).hexdigest(), size=len(self.data))
        self.record = dict(id=self.name, payloadPath=self.payload, artifacts={"raw": self.raw})
        self.registry = dict(schemaVersion=1, subsystems=[None, {"id": "android"}, {"id": "windows"},
                                                          {"id": 42}, self.record])
        self.metadata = dict(schemaVersion=1, subsystem=self.name, artifacts={"raw": self.raw})
        self.fetch = self.enterContext(patch.object(ext.urllib.request, "urlopen", side_effect=self.response))

    def response(self, request, timeout):
        values = {"manifest.json": json.dumps(self.registry).encode(), self.payload: json.dumps(self.metadata).encode(),
                  self.image: self.data}
        return io.BytesIO(values[request.full_url.removeprefix(self.base + "/")])

    def test_registered_extension_is_verified_and_activated(self):
        self.ops.install(self.name, self.base, ":1.20")
        self.assertEqual((self.archive / self.image).read_bytes(), self.data)
        self.assertEqual(json.loads((self.archive / self.payload).read_bytes()), self.metadata)
        self.service.authorize.assert_called_once_with(":1.20", "org.appmage.subsystem.install", session_agent=True)
        self.service.run_helper.assert_called_once_with("enable", self.name, timeout=1800)

    def test_retired_ids_cannot_reach_download_or_activation(self):
        for name in ("android", "windows"):
            for action in (self.ops.install, self.ops.update):
                with self.assertRaises(ext.dbus.exceptions.DBusException):
                    action(name, self.base, ":1.20")
        self.fetch.assert_not_called()
        self.service.run_helper.assert_not_called()

    def test_missing_ambiguous_or_redirected_entries_never_guess_downloads(self):
        for entries in ([], [self.record]*2, [dict(self.record, payloadPath="other.payload.json")],
                        [dict(self.record, payloadUrl="file:///tmp/other")],
                        [dict(self.record, artifacts={"raw": {"file": "appmage-android.raw.zst"}})]):
            self.registry["subsystems"] = entries
            self.fetch.reset_mock()
            with self.assertRaises((ValueError, ext.dbus.exceptions.DBusException)):
                self.ops.download_and_stage(self.name, self.base)
            self.assertEqual(self.fetch.call_count, 1)
            self.assertEqual(list(self.archive.iterdir()), [])

    def test_bad_update_keeps_previous_metadata_and_image(self):
        for name in (self.image, self.payload):
            (self.archive / name).write_bytes(b"prior")
        self.data += b"changed"
        with self.assertRaises(ext.dbus.exceptions.DBusException):
            self.ops.update(self.name, self.base, ":1.20")
        self.service.run_helper.assert_not_called()
        self.assertEqual({p.name: p.read_bytes() for p in self.archive.iterdir()},
                         {self.image: b"prior", self.payload: b"prior"})
