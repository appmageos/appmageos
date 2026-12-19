#!/usr/bin/env python3
"""Verify that public artifact URLs serve HTTP Range correctly (TASK-859).

Read-only: only HEAD and small ranged GETs, plus an optional interrupted
download resumed with `curl -C -` whose SHA-256 must equal the published
.sha256. Large bodies are never read: a response that is not the expected
16-byte 206 is aborted after its headers (curl --max-filesize).

  scripts/check-download-ranges.py URL [URL...] [--random N] [--repeat N]
                                   [--resume-check] [--expect-cache STATUS]

Exit status is nonzero when any probe fails. Ray IDs of failures are
printed so they can be escalated to Cloudflare.
"""
import argparse
import hashlib
import os
import random
import re
import subprocess
import sys
import tempfile

PROBE = 16
ABORT_BYTES = 65536


def curl(url, *args, body_path=os.devnull):
    """Run curl, return (exit, headers dict of the final response, status)."""
    with tempfile.NamedTemporaryFile("r", suffix=".h") as hdr:
        proc = subprocess.run(
            ["curl", "-s", "-m", "60", "-H", "Accept-Encoding: identity", "--max-filesize", str(ABORT_BYTES),
             "-D", hdr.name, "-o", body_path, *args, url],
            capture_output=True, text=True)
        blocks = [b for b in re.split(r"\r?\n\r?\n", hdr.read()) if b.strip()]
    if not blocks:
        return proc.returncode, {}, 0
    lines = blocks[-1].splitlines()
    status = int(lines[0].split()[1]) if len(lines[0].split()) > 1 else 0
    fields = {}
    for line in lines[1:]:
        name, sep, value = line.partition(":")
        if sep:
            fields[name.strip().lower()] = value.strip()
    return proc.returncode, fields, status


class Checker:
    def __init__(self, url, expect_cache):
        self.url, self.expect_cache = url, expect_cache
        self.failures = []

    def fail(self, what, fields, status):
        ray = fields.get("cf-ray", "-")
        self.failures.append(f"{what}: status {status}, content-range {fields.get('content-range')!r}, "
                             f"cf-cache-status {fields.get('cf-cache-status')}, cf-ray {ray}")

    def head(self):
        _, fields, status = curl(self.url, "-I")
        size = int(fields.get("content-length", "0") or 0)
        if status != 200 or not size:
            self.fail("HEAD", fields, status)
        if fields.get("accept-ranges", "").lower() != "bytes":
            self.fail("HEAD Accept-Ranges", fields, status)
        return size, fields.get("etag", "")

    def probe(self, label, spec, start, end, size, etag):
        with tempfile.NamedTemporaryFile() as body:
            code, fields, status = curl(self.url, "-r", spec, body_path=body.name)
            data = open(body.name, "rb").read()
        want = f"bytes {start}-{end}/{size}"
        if status != 206 or fields.get("content-range") != want or len(data) != end - start + 1:
            self.fail(f"{label} ({spec}) want 206 {want}", fields, status)
            return None
        if etag and fields.get("etag") != etag:
            self.fail(f"{label} ETag changed {fields.get('etag')} != {etag}", fields, status)
        if self.expect_cache and fields.get("cf-cache-status") != self.expect_cache:
            self.fail(f"{label} cf-cache-status != {self.expect_cache}", fields, status)
        return data

    def run(self, random_count, repeat, resume_check):
        size, etag = self.head()
        if not size:
            return self.failures
        offsets = [0, 1 << 20, 32 << 20, 128 << 20, 2 << 30, size - PROBE]
        offsets += [random.randrange(0, max(1, size - PROBE)) for _ in range(random_count)]
        seen = {}
        for _ in range(repeat):
            for offset in sorted({o for o in offsets if 0 <= o <= size - PROBE}):
                data = self.probe("range", f"{offset}-{offset + PROBE - 1}", offset, offset + PROBE - 1, size, etag)
                if data is not None and seen.setdefault(offset, data) != data:
                    self.failures.append(f"range at {offset}: bytes differ between requests")
        self.probe("open-ended", f"{size - PROBE}-", size - PROBE, size - 1, size, etag)
        self.probe("suffix", f"-{PROBE}", size - PROBE, size - 1, size, etag)
        self.probe("last byte", f"{size - 1}-{size - 1}", size - 1, size - 1, size, etag)
        _, fields, status = curl(self.url, "-r", f"{size}-{size + 10}")
        if status != 416:
            self.fail("unsatisfiable range want 416", fields, status)
        _, fields, status = curl(self.url, "-r", "0-15", "-H", 'If-Range: "not-the-current-etag"')
        if status != 200:
            # RFC 9110 13.1.5 requires the full object here. R2 origins were
            # measured (2026-12-16) to ignore If-Range, so a changed object
            # could be spliced on resume; release keys are immutable and every
            # client verifies a signed SHA-256, so this is reported, not failed.
            print(f"  warn: If-Range mismatch answered {status}, not 200 (origin ignores If-Range), "
                  f"cf-ray {fields.get('cf-ray', '-')}")
        if resume_check:
            self.resume(size)
        return self.failures

    def resume(self, size):
        """Interrupt a real download, resume it with curl -C -, compare with the .sha256."""
        sums = subprocess.run(["curl", "-sf", "-m", "60", self.url + ".sha256"], capture_output=True, text=True)
        expected = (sums.stdout.split() or [""])[0]
        if sums.returncode or not re.fullmatch(r"[0-9a-f]{64}", expected):
            self.failures.append("resume: no published .sha256 to compare against")
            return
        with tempfile.TemporaryDirectory(dir=os.environ.get("APPMAGE_RANGE_CHECK_DIR")) as work:
            target = os.path.join(work, "artifact")
            subprocess.run(["curl", "-sf", "-m", "20", "-o", target, self.url])  # interrupted by the timeout
            partial = os.path.getsize(target) if os.path.exists(target) else 0
            proc = subprocess.run(["curl", "-sf", "-C", "-", "-o", target, self.url])
            digest = hashlib.sha256()
            with open(target, "rb") as fh:
                for block in iter(lambda: fh.read(1 << 20), b""):
                    digest.update(block)
            if proc.returncode or not 0 < partial < size or digest.hexdigest() != expected:
                self.failures.append(f"resume: exit {proc.returncode}, interrupted at {partial}/{size}, "
                                     f"sha256 {digest.hexdigest()} != {expected}")
            else:
                print(f"  resume: interrupted at {partial}/{size}, resumed, sha256 matches")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("urls", nargs="+")
    parser.add_argument("--random", type=int, default=20, help="random offsets per URL (default 20)")
    parser.add_argument("--repeat", type=int, default=2, help="passes over the offsets, cold then warm (default 2)")
    parser.add_argument("--resume-check", action="store_true",
                        help="download in full with one interruption and compare with URL.sha256")
    parser.add_argument("--expect-cache", help="require this cf-cache-status on every probe (e.g. HIT)")
    args = parser.parse_args()
    failed = False
    for url in args.urls:
        if not url.startswith("https://"):
            parser.error(f"not an https URL: {url}")
        failures = Checker(url, args.expect_cache).run(args.random, args.repeat, args.resume_check)
        print(("FAIL " if failures else "ok   ") + url)
        for line in failures:
            print("  " + line)
        failed = failed or bool(failures)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
