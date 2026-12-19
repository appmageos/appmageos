"""Android archive integrity, resume and atomic publication."""
import hashlib
import io
import runpy
import http.server
import subprocess
import threading
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/appmage"))
import android_box_images as images


class ImageTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.current = self.root / "images/current"
        self.archives = {}
        self.requests = []
        pins = patch.dict(images.PINS)
        pins.start()
        self.addCleanup(pins.stop)
        self.pack("VANILLA", "system.img")
        self.pack("MAINLINE", "vendor.img")

    def pack(self, variant, filename):
        data = io.BytesIO()
        with zipfile.ZipFile(data, "w") as archive:
            archive.writestr(filename, variant)
        value = data.getvalue()
        self.archives[variant] = value
        images.PINS[variant] = ("20260927", len(value), hashlib.sha256(value).hexdigest())

    def fetch(self, url, target, size):
        variant = "VANILLA" if "VANILLA" in url else "MAINLINE"
        with target.open("ab") as output:
            self.requests.append((url, output.tell()))
            output.write(self.archives[variant][output.tell():])
        return True

    def stage(self, fetch=None, variant="VANILLA"):
        images.stage(self.root, variant, "https://fixture.invalid", fetch or self.fetch)

    def test_local_mirror_matches_the_provider_and_never_serves_partial_archives(self):
        prepare = runpy.run_path(str(Path(__file__).resolve().parents[1] / "mirror-waydroid-ota.py"))["prepare"]
        self.pack("GAPPS", "system.img")
        dist = self.root / "dist"
        mirror = dist / "subsystems/ota"
        with self.assertRaisesRegex(ValueError, "VANILLA.*GAPPS.*MAINLINE"):
            prepare(dist, check=True)
        self.assertFalse(dist.exists())

        def upstream(url, target, size):
            key = next(k for k in images.PINS if f"-{k}-" in url)
            self.assertEqual(url, f"https://sourceforge.net/projects/waydroid/files/images/{images.archive_name(key)}/download")
            self.assertEqual(size, len(self.archives[key]))
            with target.open("ab") as output:
                self.requests.append((key, output.tell()))
                if key == "GAPPS" and output.tell() == 0:
                    output.write(self.archives[key][:11])
                    raise TimeoutError()
                output.write(self.archives[key][output.tell():])
            return True

        with self.assertRaises(TimeoutError):
            prepare(dist, fetch=upstream)
        self.assertFalse((mirror / images.archive_name("GAPPS")).exists())
        self.assertFalse(list(mirror.rglob("*.part")))
        prepare(dist, fetch=upstream)
        self.assertEqual(self.requests, [("VANILLA", 0), ("GAPPS", 0), ("GAPPS", 11), ("MAINLINE", 0)])
        prepare(dist, check=True)
        prepare(dist, fetch=lambda *_: self.fail("unexpected network access"))
        for variant in ("VANILLA", "GAPPS"):
            def local(url, target, size):
                self.assertTrue(url.startswith("https://fixture.invalid/"))
                target.write_bytes((mirror / url.removeprefix("https://fixture.invalid/")).read_bytes())
                return True
            (self.root / variant).mkdir()
            images.stage(self.root / variant, variant, "https://fixture.invalid", local)
            self.assertEqual((self.root / variant / "images/current/system.img").read_bytes(), variant.encode())

        broken = mirror / images.archive_name("VANILLA")
        broken.write_bytes(b"x" * images.PINS["VANILLA"][1])
        with self.assertRaisesRegex(ValueError, "VANILLA"):
            prepare(dist, check=True)
        prepare(dist, fetch=upstream)
        self.assertEqual(self.requests[-1], ("VANILLA", 0))
        prepare(dist, check=True)

    def test_offline_reuse_and_reject_variant_change(self):
        self.stage()
        self.stage()
        self.assertEqual(len(self.requests), 2)
        with self.assertRaises(ValueError):
            self.stage(variant="GAPPS")
        (self.current / "vendor.img").write_bytes(b"")
        with self.assertRaises(ValueError):
            self.stage()

    def test_resume_after_interruption(self):
        def interrupt(url, path, size):
            if "MAINLINE" in url:
                path.write_bytes(self.archives["MAINLINE"][:20])
                raise TimeoutError()
            return self.fetch(url, path, size)
        with self.assertRaises(TimeoutError):
            self.stage(interrupt)
        self.assertFalse(self.current.exists())
        self.stage()
        self.assertEqual([offset for _, offset in self.requests], [0, 20])
        self.assertEqual((self.current / "vendor.img").read_bytes(), b"MAINLINE")
        self.assertFalse(list((self.root / "runtime").iterdir()))

    def test_curl_recovers_interrupted_transfers_and_bounds_retries(self):
        payload = self.archives["VANILLA"]
        calls = []
        class Mirror(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                offset = self.headers.get("Range")
                calls.append(offset)
                if self.path == "/busy":
                    self.send_error(503)
                    return
                if self.path == "/missing":
                    self.send_error(404)
                    return
                if self.path == "/refuse" and offset:
                    self.send_error(416)
                    return
                resume = offset and self.path != "/ignore"
                self.send_response(206 if resume else 200)
                if resume:
                    self.send_header("Content-Range", f"bytes 17-{len(payload)-1}/{len(payload)}")
                self.send_header("Content-Length", str(len(payload) - (17 if resume else 0)))
                self.end_headers()
                self.wfile.write(payload[17:] if resume else payload[:17] if len(calls) == 1 else payload)

        with http.server.HTTPServer(("127.0.0.1", 0), Mirror) as server, patch.object(images.time,"sleep"):
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                url = "http://127.0.0.1:" + str(server.server_port)
                for route in ("/resume", "/refuse", "/ignore"):
                    calls.clear()
                    target = self.root / route[1:]
                    self.assertTrue(images.download(url + route, target, len(payload)))
                    self.assertEqual(calls, [None, "bytes=17-"] + ([] if route == "/resume" else [None]))
                    self.assertEqual(target.read_bytes(), payload)
                calls.clear()
                with self.assertRaises(subprocess.CalledProcessError):
                    images.download(url + "/busy", self.root / "busy", len(payload))
                self.assertEqual(len(calls), 3)
                calls.clear()
                self.assertFalse(images.download(url + "/missing", self.root / "missing", len(payload)))
                self.assertEqual(len(calls), 1)
            finally:
                server.shutdown()
                thread.join()

    def test_transfer_progress_reports_only_active_pinned_archive_bytes(self):
        cache = self.root / "runtime"
        def fetch(url, target, size):
            self.assertEqual(images.transfer_progress(cache), {"downloadedBytes":0, "totalBytes":size})
            key = "VANILLA" if "VANILLA" in url else "MAINLINE"
            target.write_bytes(self.archives[key][:12])
            self.assertEqual(images.transfer_progress(cache), {"downloadedBytes":12, "totalBytes":size})
            return self.fetch(url, target, size)
        self.stage(fetch)
        self.assertIsNone(images.transfer_progress(cache))

    def test_only_missing_mirror_files_fall_back(self):
        def missing(url, path, size):
            if url.startswith("https://fixture.invalid/"):
                return False
            return self.fetch(url, path, size)
        self.stage(missing)
        self.assertTrue(all(url.startswith("https://sourceforge.net/") for url, _ in self.requests))

    def test_reject_corrupt_download_without_fallback(self):
        self.archives["MAINLINE"] = bytes(len(self.archives["MAINLINE"]))
        with self.assertRaisesRegex(ValueError, "verification"):
            self.stage()
        self.assertFalse(self.current.exists())
        self.assertEqual(len(self.requests), 2)

    def test_unexpected_member_never_extracted(self):
        self.pack("MAINLINE", "../../escape")
        with self.assertRaisesRegex(ValueError, "contents"):
            self.stage()
        self.assertFalse(self.current.exists())
        self.assertFalse((self.root / "escape").exists())


if __name__ == "__main__":
    unittest.main()
