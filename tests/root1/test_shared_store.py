"""What every account uses gets into the shared stores only when it is proven, and old entries are read once."""
import contextlib
import hashlib
import io
import json
import os
import pathlib
import sys
import tarfile
import tempfile
import types
import unittest
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import download_manager, owner_identity  # noqa: E402
from appmage_dbus_server.jobs import JobStore  # noqa: E402
from appmage_storage_server import shared_store as store  # noqa: E402

sha = lambda data: hashlib.sha256(data).hexdigest()
ME = os.getuid()
UNPROVEN = 0o664
REAL_DOWNLOADS = store.DOWNLOADS


class SharedStoreTests(unittest.TestCase):
    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.root = pathlib.Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        packed = io.BytesIO()
        with tarfile.open(fileobj=packed, mode="w:bz2") as archive:
            item = tarfile.TarInfo("voice/model.onnx")
            item.size = 5
            archive.addfile(item, io.BytesIO(b"voice"))
        self.archive = packed.getvalue()
        (self.root / "catalogue").write_text(json.dumps({
            "llm/small": {"files": {"a.gguf": sha(b"model"), "b.gguf": sha(b"other")}, "archive": None},
            "tts/voice": {"files": {"v.tar.bz2": sha(self.archive)}, "archive": "voice"}}))
        for name, value in (("MODELS", self.root / "models"), ("ASSETS", self.root / "assets"), ("LEDGER", self.root / "ledger"),
                            ("CATALOGUE", self.root / "catalogue"), ("DOWNLOADS", self.root / "downloads"), ("OWNER", (ME, os.getgid())), ("KEEP_FREE", 0)):
            self.stack.enter_context(mock.patch.object(store, name, value))
        self.stack.enter_context(mock.patch.object(owner_identity, "RESOLVER", lambda _uid: None))
        for kind in store.KINDS:
            (store.MODELS / kind).mkdir(parents=True)
        self.objects = store.ASSETS / "objects/sha256"
        self.objects.mkdir(parents=True)

    def file(self, data, name="file", folder=None, mode=UNPROVEN):
        path = (folder or self.root) / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        path.chmod(mode)
        return path

    def refused(self, code, call, *args):
        with self.assertRaisesRegex(store.NotAdded, code):
            call(*args)

    def test_an_asset_gets_the_name_of_its_content_and_no_other(self):
        good = self.file(b"asset")
        self.refused("checksum-mismatch", store.add_asset, ME, sha(b"something else"), good)
        self.assertEqual([], os.listdir(self.objects))
        self.assertFalse(store.add_asset(ME, sha(b"asset"), good))
        self.assertTrue(store.add_asset(ME, sha(b"asset"), "/nowhere"), "there already: nothing is read")
        entry = self.objects / sha(b"asset")
        self.assertEqual((b"asset", store.PROVEN), (entry.read_bytes(), entry.stat().st_mode & 0o777))
        self.assertEqual([], os.listdir(store.ASSETS / ".incoming"))
        self.refused("not-found", store.add_asset, ME, sha(b"x"), "/nowhere")

    def test_an_unproven_entry_is_replaced_and_not_believed(self):
        self.file(b"planted", sha(b"asset"), self.objects)
        self.assertFalse(store.add_asset(ME, sha(b"asset"), self.file(b"asset")))
        self.assertEqual(b"asset", (self.objects / sha(b"asset")).read_bytes())

    def test_a_model_is_the_one_the_catalogue_lists(self):
        for name in ("llm/small/c.gguf", "llm/none/a.gguf", "../small/a.gguf", "llm/small/../../x"):
            self.refused("not-found", store.add_model, ME, name, self.file(b"model"))
        self.refused("checksum-mismatch", store.add_model, ME, "llm/small/a.gguf", self.file(b"another model"))
        self.assertFalse((store.MODELS / "llm/small/a.gguf").exists())
        cached = self.file(b"model", f"u{ME}/small/a.gguf", store.DOWNLOADS)
        store.add_model(ME, "llm/small/a.gguf", cached)
        self.assertEqual(b"model", (store.MODELS / "llm/small/a.gguf").read_bytes())
        self.assertFalse(cached.exists(), "the download worker's copy is not kept twice")
        kept = self.file(b"other")
        store.add_model(ME, "llm/small/b.gguf", kept)
        self.assertTrue(kept.exists())

    def test_a_model_goes_from_the_download_job_into_the_store(self):
        self.assertEqual(download_manager.DESTINATION_CLASSES["ai-model-artifact"][0], REAL_DOWNLOADS)
        service = types.SimpleNamespace(sender_uid=lambda _sender: ME, require=mock.Mock(), run_command=lambda *_args, **_options: "")
        with mock.patch.dict(download_manager.DESTINATION_CLASSES, {"ai-model-artifact": (store.DOWNLOADS, True)}):
            manager = download_manager.DownloadManagerOperations(service, store=JobStore(root=self.root / "jobs"))
            job = json.loads(manager.create(json.dumps({"provider": "http", "destinationClass": "ai-model-artifact", "artifact": "small/a.gguf",
                                                        "sources": ["https://example.com/a.gguf"], "expectedSha256": sha(b"model")}), ":1.2"))["jobId"]
            path = pathlib.Path(json.loads(manager.get(job, ":1.2"))["job"]["path"])
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"model")  # what the worker does
        store.add_model(ME, "llm/small/a.gguf", str(path))
        self.assertEqual(b"model", (store.MODELS / "llm/small/a.gguf").read_bytes())
        self.assertFalse(path.exists(), "the download is not kept twice")

    def test_only_the_callers_own_download_is_deleted(self):
        store.add_model(ME, "llm/small/a.gguf", self.file(b"model"))
        theirs = self.file(b"theirs", f"u{ME + 1}/small/a.gguf", store.DOWNLOADS)
        mine = store.DOWNLOADS / f"u{ME}"
        mine.mkdir()
        (mine / "link").symlink_to(theirs.parent)
        for path in (theirs, mine / "link/a.gguf", f"{mine}/../u{ME + 1}/small/a.gguf", mine, store.DOWNLOADS):
            store.add_model(ME, "llm/small/a.gguf", path)
            self.assertTrue(theirs.exists(), path)

    def test_the_reason_a_copy_stopped_is_the_one_that_is_told(self):
        source = self.file(b"model" * 100_000)
        asked = []

        def cancelled():  # the unit's signal ends the reader first, then the worker hears of it
            asked.append(True)
            return len(asked) > 1
        reader = 'import os, signal; os.kill(os.getpid(), signal.SIGINT)'
        popen = store.subprocess.Popen
        with mock.patch.object(store.subprocess, "Popen", lambda _command, **options: popen([sys.executable, "-c", reader], **options)):
            self.refused("cancelled", store.add_model, ME, "llm/small/a.gguf", source, cancelled)
            self.refused("not-found", store.add_model, ME, "llm/small/a.gguf", source)
        with mock.patch.object(popen, "kill", side_effect=PermissionError), mock.patch.object(store, "KEEP_FREE", 1 << 62):
            self.refused("disk-full", store.add_model, ME, "llm/small/a.gguf", source)

    def test_an_asset_that_never_ends_stops(self):
        popen = store.subprocess.Popen
        with mock.patch.object(store, "ASSET_SECONDS", 1), \
             mock.patch.object(store.subprocess, "Popen", lambda _command, **options: popen(["/usr/bin/yes"], **options)):
            self.refused("write-failed", store.add_asset, ME, sha(b"asset"), "/x")

    def test_an_archive_is_unpacked_by_root_in_place_of_what_was_there(self):
        self.file(b"planted", "voice/model.onnx", store.MODELS / "tts/voice")
        store.add_model(ME, "tts/voice/v.tar.bz2", self.file(self.archive))
        self.assertEqual(b"voice", (store.MODELS / "tts/voice/voice/model.onnx").read_bytes())

    def test_a_cancelled_or_too_large_copy_leaves_nothing(self):
        self.refused("cancelled", store.add_model, ME, "llm/small/a.gguf", self.file(b"model"), lambda: True)
        with mock.patch.object(store, "MAX_ASSET", 3):
            self.refused("write-failed", store.add_asset, ME, sha(b"asset"), self.file(b"asset"))
        self.assertEqual([[], []], [os.listdir(root / ".incoming") for root in (store.MODELS, store.ASSETS)])

    def test_entries_from_before_are_read_once_and_only_the_proven_stay(self):
        self.file(b"asset", sha(b"asset"), self.objects)
        self.file(b"planted", sha(b"x"), self.objects)
        self.file(b"y", "not-a-hash", self.objects)
        outside = self.file(b"secret", "outside")
        (self.objects / sha(b"link")).symlink_to(outside)
        self.file(b"model", "a.gguf", store.MODELS / "llm/small")
        self.file(b"planted", "b.gguf", store.MODELS / "llm/small")
        self.file(self.archive, "v.tar.bz2", store.MODELS / "tts/voice")
        self.file(b"unlisted", "x.gguf", store.MODELS / "llm/unknown")
        log = types.SimpleNamespace(event=mock.Mock())
        self.assertTrue(store.check_all(log, pause=lambda _s: None))
        self.assertEqual([sha(b"asset")], os.listdir(self.objects))
        self.assertEqual(b"secret", outside.read_bytes())
        self.assertEqual(["a.gguf"], os.listdir(store.MODELS / "llm/small"))
        self.assertEqual(b"voice", (store.MODELS / "tts/voice/voice/model.onnx").read_bytes())
        self.assertTrue((store.MODELS / "llm/unknown/x.gguf").exists())
        with mock.patch.object(store, "prove", side_effect=AssertionError("read again")):
            store.check_all(log)

    def test_a_file_that_a_program_can_still_write_waits(self):
        path = self.file(b"asset", sha(b"asset"), self.objects)
        log = types.SimpleNamespace(event=mock.Mock())
        with path.open("r+b"):
            self.assertFalse(store.check_all(log, pause=lambda _s: None))
            self.assertEqual(store.PENDING, path.stat().st_mode & 0o777)
        self.assertTrue(store.check_all(log, pause=lambda _s: None))
        self.assertEqual(store.PROVEN, path.stat().st_mode & 0o777)

    def test_who_added_a_model_or_an_administrator_deletes_it(self):
        store.add_model(ME, "llm/small/a.gguf", self.file(b"model"))
        service = types.SimpleNamespace(uid=ME + 1, sender_uid=lambda _sender: service.uid)
        operations = store.SharedStoreOperations(service)
        with mock.patch.object(store.authorization, "is_administrator", return_value=False):
            with self.assertRaisesRegex(Exception, "Another account"):
                operations.remove_model("llm/small", ":1.2")
            for bad in ("llm", "llm/..", "assets/x", "../llm/small", "llm/small/a.gguf", ""):
                with self.assertRaises(Exception):
                    operations.remove_model(bad, ":1.2")
            self.assertTrue((store.MODELS / "llm/small/a.gguf").exists())
            self.assertTrue(json.loads(operations.remove_model("llm/none", ":1.2"))["ok"], "what is not there is nobody's")
            service.uid = ME
            operations.remove_model("llm/small", ":1.2")
        self.assertFalse((store.MODELS / "llm/small").exists())
        store.add_model(ME, "llm/small/a.gguf", self.file(b"model"))
        service.uid = ME + 1
        with mock.patch.object(store.authorization, "is_administrator", return_value=True):
            operations.remove_model("llm/small", ":1.2")
        self.assertFalse((store.MODELS / "llm/small").exists())

    def test_a_model_whose_files_were_removed_belongs_to_who_adds_it_next(self):
        owner = lambda: json.loads(store._ledger("llm/small").read_text())["ownerUid"]
        log = types.SimpleNamespace(event=mock.Mock())
        self.file(b"not what its name says", "a.gguf", store.MODELS / "llm/small")
        store.note_owner("llm/small", ME + 1)  # as the check of old entries does for another account's folder
        store.check_all(log, pause=lambda _s: None)
        self.assertEqual([], os.listdir(store.MODELS / "llm/small"))
        store.add_model(ME, "llm/small/a.gguf", self.file(b"model"))
        self.assertEqual(ME, owner())
        # While something of the first account is there, it stays the owner: the same file again, or a second one.
        store.note_owner("llm/small", ME + 1, anew=True)
        store.add_model(ME, "llm/small/a.gguf", self.file(b"model"))
        store.add_model(ME, "llm/small/b.gguf", self.file(b"other"))
        self.assertEqual(ME + 1, owner())

    def test_the_job_unit_may_become_the_person_whose_file_it_reads(self):
        unit = (pathlib.Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/systemd/system/appmage-job@.service").read_text()
        for setting in ("CapabilityBoundingSet=", "AmbientCapabilities="):
            line = next(line for line in unit.splitlines() if line.startswith(setting))
            self.assertLessEqual({"CAP_SETUID", "CAP_SETGID", "CAP_KILL"}, set(line.removeprefix(setting).split()))

    def test_a_request_is_a_name_and_an_absolute_path(self):
        operations = store.SharedStoreOperations(types.SimpleNamespace(sender_uid=lambda _sender: ME))
        for bad in ("[]", "x", '{"sha256":"ab","path":"/x"}', json.dumps({"sha256": "a" * 64, "path": "x"}),
                    json.dumps({"sha256": "a" * 64, "path": "/x", "uid": "0"}), json.dumps({"sha256": "a" * 64, "path": "/x\0"})):
            with self.assertRaises(Exception) as caught:
                operations.add_asset(bad, ":1.2")
            self.assertIn("InvalidArgument", caught.exception.get_dbus_name())


if __name__ == "__main__":
    unittest.main()
