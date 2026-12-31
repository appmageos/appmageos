"""appmage-download-worker waits for the network instead of failing.

First-Run spec §2: every attempt has a connect timeout, a stall limit and an
overall limit; "the network is down or behind a sign-in page" is a distinct
outcome (job phase waiting-for-network, exit 75, the .part kept for the next
job) from a real failure (not found, refused, checksum, disk full), and the
job's reason is a code, never a URL or curl output.
"""
import http.server
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
from pathlib import Path
import socket
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/appmage"
sys.path.insert(0, str(ROOT))

_loader = SourceFileLoader("appmage_download_worker_net", str(ROOT / "appmage-download-worker"))
worker = module_from_spec(spec_from_loader(_loader.name, _loader))
_loader.exec_module(worker)


def _closed_port_url():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    return f"http://127.0.0.1:{port}/models/model.gguf"


class Source(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self):
        super().__init__(("127.0.0.1", 0), Handler)
        self.body = bytes(range(256)) * 1024          # 256 KiB
        self.mode = "ok"                              # ok | 404 | 503 | portal | stall-once
        self.requests = 0

    @property
    def url(self):
        return f"http://127.0.0.1:{self.server_address[1]}/models/model.gguf"


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_GET(self):
        src = self.server
        src.requests += 1
        if self.path.startswith("/to/"):
            self.send_response(302)
            self.send_header("Location", self.path[len("/to/"):])
            self.send_header("Content-Length", "4")
            self.end_headers()
            self.wfile.write(b"away")
            return
        if src.mode in ("404", "503"):
            payload = b"<html>error</html>"
            self.send_response(int(src.mode))
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        if src.mode == "portal":
            payload = b"<html><body>Sign in to this Wi-Fi</body></html>"
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        start = 0
        wanted = self.headers.get("Range")
        if wanted:
            start = int(wanted.split("=")[1].rstrip("-"))
        payload = src.body[start:]
        self.send_response(206 if start else 200)
        self.send_header("Content-Type", "application/octet-stream")
        if src.mode == "no-length":
            self.send_header("Connection", "close")
            self.close_connection = True
        else:
            self.send_header("Content-Length", str(len(payload)))
        self.send_header("ETag", '"v1"')
        if start:
            self.send_header("Content-Range", f"bytes {start}-{len(src.body) - 1}/{len(src.body)}")
        self.end_headers()
        if src.mode == "stall-once" and src.requests == 1:
            self.wfile.write(payload[:50_000])
            self.wfile.flush()
            time.sleep(20)                            # a dead connection that never closes
            return
        self.wfile.write(payload)


class Case(unittest.TestCase):
    def setUp(self):
        self.src = Source()
        threading.Thread(target=self.src.serve_forever, daemon=True).start()
        self.addCleanup(self.src.server_close)
        self.addCleanup(self.src.shutdown)
        self.dir = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.dest = self.dir / "model.gguf"
        self.enterContext(patch.object(worker.time, "sleep", lambda _s: None))

    def fetch(self, url=None):
        return worker._fetch_resumable(url or self.src.url, str(self.dest), lambda **_kw: None,
                                       len(self.src.body))


class NetworkOutcomeTests(Case):
    def test_unreachable_source_is_network_unavailable_and_keeps_the_part(self):
        part = Path(str(self.dest) + ".part")
        part.write_bytes(b"x" * 1000)
        started = time.monotonic()
        with self.assertRaises(worker.TransferError) as caught:
            self.fetch(_closed_port_url())
        self.assertEqual(caught.exception.code, worker.NETWORK_UNAVAILABLE)
        self.assertLess(time.monotonic() - started, 20)
        self.assertEqual(part.read_bytes(), b"x" * 1000)   # the next job resumes it

    def test_every_attempt_has_connect_stall_and_overall_limits(self):
        seen = []
        real_popen = worker.subprocess.Popen

        def spy(cmd, *args, **kwargs):
            seen.append(cmd)
            return real_popen(cmd, *args, **kwargs)

        with patch.object(worker.subprocess, "Popen", spy):
            self.assertTrue(self.fetch())
        cmd = seen[0]
        for flag in ("--connect-timeout", "--speed-limit", "--speed-time", "--max-time"):
            self.assertIn(flag, cmd)

    def test_stalled_connection_is_cut_and_resumed(self):
        self.src.mode = "stall-once"
        with patch.object(worker, "STALL_SECONDS", 2), patch.object(worker, "STALL_BYTES_PER_S", 1000):
            started = time.monotonic()
            self.assertTrue(self.fetch())
        self.assertLess(time.monotonic() - started, 15)
        self.assertEqual(self.dest.read_bytes(), self.src.body)
        self.assertEqual(self.src.requests, 2)

    def test_not_found_fails_at_once_with_its_own_code(self):
        self.src.mode = "404"
        with self.assertRaises(worker.TransferError) as caught:
            self.fetch()
        self.assertEqual(caught.exception.code, worker.NOT_FOUND)
        self.assertEqual(self.src.requests, 1)

    def test_server_error_is_not_network_down(self):
        self.src.mode = "503"
        with self.assertRaises(worker.TransferError) as caught:
            self.fetch()
        self.assertEqual(caught.exception.code, worker.SERVER_UNAVAILABLE)

    def test_sign_in_page_is_never_saved_as_the_file(self):
        self.src.mode = "portal"
        with self.assertRaises(worker.TransferError) as caught:
            self.fetch()
        self.assertEqual(caught.exception.code, worker.NETWORK_UNAVAILABLE)
        self.assertFalse(self.dest.exists())
        part = Path(str(self.dest) + ".part")
        self.assertFalse(part.exists() and b"<html" in part.read_bytes())


class SizeLimitTests(Case):
    def limited(self, limit):
        return worker._fetch_resumable(self.src.url, str(self.dest), lambda **_kw: None, None, limit)

    def test_a_file_over_its_limit_is_stopped_and_nothing_is_kept(self):
        for announced in (True, False):
            self.src.mode = "ok" if announced else "no-length"
            with self.assertRaises(worker.TransferError) as caught:
                self.limited(len(self.src.body) - 1)
            self.assertEqual(caught.exception.code, worker.TOO_LARGE)
            self.assertEqual(list(self.dir.iterdir()), [])

    def test_a_file_of_exactly_its_size_arrives_also_when_resumed(self):
        Path(str(self.dest) + ".part").write_bytes(self.src.body[:1000])
        Path(str(self.dest) + ".part.validator").write_text('"v1"')
        self.assertTrue(self.limited(len(self.src.body)))
        self.assertEqual(self.dest.read_bytes(), self.src.body)

    def test_the_shared_cache_keeps_a_reserve(self):
        usage = lambda free: patch.object(worker.shutil, "disk_usage", lambda _p: worker.shutil._ntuple_diskusage(10 ** 9, 10 ** 9 - free, free))
        with usage(10 ** 7):
            self.assertFalse(worker._space_left(str(self.dest)))
        with usage(10 ** 8):
            self.assertTrue(worker._space_left(str(self.dest)))

    def test_the_accounts_folder_keeps_its_mode(self):
        folder = self.dir / "u1000"
        (folder / "a").mkdir(parents=True)
        folder.chmod(0o750)
        (folder / "a/x").write_bytes(b"x")
        with patch.object(worker, "CACHE_ROOT", str(self.dir)):
            worker._relax_cache_permissions(str(folder / "a/x"), str(folder))
        self.assertEqual(folder.stat().st_mode & 0o777, 0o750)
        self.assertEqual((folder / "a").stat().st_mode & 0o777, 0o755)


class InternetOnlyTests(Case):
    """A download an account asked for reaches the internet and the computer's own portal, nothing nearer."""

    def setUp(self):
        super().setUp()
        self.port = self.src.server_address[1]
        self.portal = "https://portal.example"
        self.enterContext(patch("appmage_dbus_server.system_config.resolve_portal_url", lambda: self.portal))

    def get(self, url):
        return worker._fetch_resumable(url, str(self.dest), lambda **_kw: None, None, None, internet_only=True)

    def refused(self, url, code):
        with self.assertRaises(worker.TransferError) as caught:
            self.get(url)
        self.assertEqual(caught.exception.code, code)
        self.assertFalse(self.dest.exists())

    def test_addresses_of_this_computer_and_its_network_are_not_the_internet(self):
        for address in ("127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1", "169.254.1.1", "100.64.0.1", "0.0.0.0", "224.0.0.1",
                        "::1", "fe80::1%eth0", "fd00::1", "::ffff:192.168.1.1", "64:ff9b::c0a8:101", "2002:c0a8:101::1", "fec0::1", "feff::1", "::c0a8:101", "::"):
            self.assertFalse(worker._on_the_internet(address), address)
        for address in ("1.1.1.1", "2606:4700:4700::1111", "64:ff9b::101:101"):
            self.assertTrue(worker._on_the_internet(address), address)

    def test_nothing_connects_to_this_computer(self):
        for host in ("127.0.0.1", "127.1", "0x7f000001", str(0x7f000001), "[::1]"):
            self.refused(f"http://{host}:{self.port}/x", worker.REJECTED)
        self.refused(f"http://localhost:{self.port}/x", worker.NETWORK_UNAVAILABLE)
        for url in (f"http://a@127.0.0.1:{self.port}/x", f"http://example.com\\@127.0.0.1:{self.port}/x", "http:///x"):
            self.refused(url, worker.REJECTED)
        self.assertEqual(self.src.requests, 0)

    def test_a_redirect_is_checked_like_the_first_address(self):
        self.portal = self.src.url  # the portal may be local; where it sends us may not
        self.refused(f"http://127.0.0.1:{self.port}/to/http://localhost:{self.port}/x", worker.NETWORK_UNAVAILABLE)
        self.refused(f"http://127.0.0.1:{self.port}/to/http://192.168.77.1/x", worker.REJECTED)

    def test_redirects_resume_and_the_portal_work(self):
        self.portal = self.src.url
        again = f"http://127.0.0.1:{self.port}"
        Path(str(self.dest) + ".part").write_bytes(self.src.body[:1000])
        Path(str(self.dest) + ".part.validator").write_text('"v1"')
        self.assertTrue(self.get(f"{again}/to/{again}/to/{again}/x"))
        self.assertEqual(self.dest.read_bytes(), self.src.body)
        self.dest.unlink()
        self.refused(f"{again}/" + f"to/{again}/" * 12 + "x", worker.REJECTED)

    def test_curl_connects_to_the_address_that_was_checked(self):
        found = [(2, 1, 6, "", ("127.0.0.1", 0)), (2, 1, 6, "", ("192.168.77.1", 0))]
        with patch.object(worker.socket, "getaddrinfo", lambda *_a, **_k: found), \
                patch.object(worker, "_on_the_internet", lambda address: address == "127.0.0.1"):
            self.assertEqual(worker._pinned("http://models.example/x"), ["--resolve", "models.example:80:127.0.0.1"])
            self.assertTrue(self.get(f"http://models.example:{self.port}/x"))
            for name in ("0xabc.example.com", "0x7f.example", "1.2.3.example"):  # names that begin like a number
                self.assertEqual(worker._pinned(f"http://{name}/x"), ["--resolve", f"{name}:80:127.0.0.1"])

    def test_only_an_accounts_download_is_limited(self):
        seen = []
        with patch.object(worker, "_try_sources", lambda *_a, **k: seen.append(k["internet_only"])):
            for folder in (str(self.dir), None):
                worker.handle_http({"destinationPath": str(self.dest), "sources": [], "accountFolder": folder}, None)
        self.assertEqual(seen, [True, False])


class FakeStore:
    def __init__(self):
        self.updates = []

    def update(self, job_id, **changes):
        self.updates.append(changes)
        return changes

    def stopped(self, job_id, state, **changes):
        return self.update(job_id, state=state, **changes)


class JobStateTests(unittest.TestCase):
    def run_with(self, error, kind="download.http"):
        store = FakeStore()

        def handler(_md, _update):
            raise error

        status = worker.run_job(store, "job", handler, {"kind": kind, "metadata": {}}, lambda **_kw: None)
        return status, store.updates[-1]

    def test_network_down_ends_waiting_for_network_with_its_exit_status(self):
        status, last = self.run_with(worker.TransferError(worker.NETWORK_UNAVAILABLE, "curl exit 7"))
        self.assertEqual(status, worker.EXIT_NETWORK)
        self.assertNotEqual(status, worker.EXIT_FAILED)
        self.assertEqual(last["phase"], "waiting-for-network")
        self.assertEqual(last["reason"], "network-unavailable")

    def test_real_failure_reason_is_a_code_without_urls_or_output(self):
        status, last = self.run_with(worker.TransferError(worker.CHECKSUM_MISMATCH, "got a, want b"))
        self.assertEqual(status, worker.EXIT_FAILED)
        self.assertEqual(last["reason"], "checksum-mismatch")
        self.assertNotIn("want", last["message"])
        status, last = self.run_with(RuntimeError("download failed after retries: https://example.invalid/x"))
        self.assertEqual(last["reason"], "transfer-failed")
        self.assertNotIn("https://", last["message"] + last["reason"])

    def test_disk_full_has_its_own_code(self):
        _status, last = self.run_with(OSError(28, "No space left on device"))
        self.assertEqual(last["reason"], "disk-full")


class CommandLine(unittest.TestCase):
    def test_an_address_is_a_web_address_and_never_an_option(self):
        seen = []

        def popen(cmd, **kwargs):
            seen.append(cmd)
            raise RuntimeError("enough")

        with tempfile.TemporaryDirectory() as folder, patch.object(worker.subprocess, "Popen", popen):
            with self.assertRaisesRegex(RuntimeError, "enough"):
                worker._fetch_resumable("--version", folder + "/x", lambda **kwargs: None)
        self.assertEqual(seen[0][-2:], ["--", "--version"])
        for option in ("--proto", "--proto-redir"):
            self.assertEqual(seen[0][seen[0].index(option) + 1], "=http,https")


class UpdateScratchTests(unittest.TestCase):
    def test_the_indexes_go_into_a_new_private_folder_that_is_gone_afterwards(self):
        seen = []

        def fetch(_url, path, _update):
            folder = Path(path).parent
            seen.append((folder, folder.stat().st_mode & 0o777))
            return False   # stopped

        with tempfile.TemporaryDirectory() as cache, patch.object(worker, "_fetch_resumable", fetch):
            request = {"destinationPath": "/dev/null", "caibxUrl": "https://x/i", "chunkStoreUrl": "https://x/s", "chunkCacheDir": cache}
            for _ in range(2):
                self.assertEqual(worker.handle_desync_blob(request, lambda *a, **k: None), "stopped")
        self.assertEqual([mode for _, mode in seen], [0o700, 0o700])
        self.assertNotEqual(seen[0][0], seen[1][0], "no name that is known before")
        self.assertFalse(any(folder.exists() for folder, _ in seen))


if __name__ == "__main__":
    unittest.main()
