#!/usr/bin/env python3
"""Reads published files back from their public address, as everybody gets them, and compares each with the local file.

    check-published.py <local file or folder> <public address> [<local> <address> ...] [--wait SECONDS]

A folder stands for every file in it. Each address is asked for with GET, read to its end and compared by SHA-256: an
answer to HEAD can look right while GET still gets an old "not found" from the cache. A wrong answer is asked for again
until --wait is over. Exit 1 names each address that is wrong, with the address that gave the answer; an old answer in
the download cache is cleared with scripts/clear-download-cache.py.
"""
import argparse
import concurrent.futures
import hashlib
import http.client
import os
import sys
import threading
import time
import urllib.parse
from pathlib import Path

BLOCK = 1 << 20
REDIRECTS = 5
AT_ONCE = 24
LOCAL = ("127.0.0.1", "localhost")  # tests


class Wrong(Exception):
    def __init__(self, why, at):
        super().__init__(why)
        self.at = at


class Reader(threading.local):
    """One connection to each host per thread, kept open: a release has tens of thousands of small parts."""

    def __init__(self, every):
        self.open = {}
        every.append(self.open)

    def request(self, url):
        parts = urllib.parse.urlsplit(url)
        if parts.scheme != "https" and not (parts.scheme == "http" and parts.hostname in LOCAL):
            raise Wrong("not a secure address", url)
        key = (parts.scheme, parts.netloc)
        for fresh in (False, True):  # a kept connection may have been closed by the other side
            if fresh or key not in self.open:
                kind = http.client.HTTPSConnection if parts.scheme == "https" else http.client.HTTPConnection
                self.open[key] = kind(parts.netloc, timeout=60)
            try:
                self.open[key].request("GET", (parts.path or "/") + (f"?{parts.query}" if parts.query else ""),
                                       headers={"Accept-Encoding": "identity", "User-Agent": "AppMageOS-Publish-Check/1"})
                return self.open[key].getresponse()
            except (OSError, http.client.HTTPException):
                self.open.pop(key).close()
                if fresh:
                    raise
        raise AssertionError("unreachable")

    def get(self, url):
        """(size, sha256, the address that answered)"""
        at = url
        for _ in range(REDIRECTS + 1):
            answer = self.request(at)
            if answer.status in (301, 302, 303, 307, 308):
                answer.read()
                at = urllib.parse.urljoin(at, answer.getheader("Location") or "")
                continue
            digest, size = hashlib.sha256(), 0
            while block := answer.read(BLOCK):
                digest.update(block)
                size += len(block)
            if answer.status != 200:
                raise Wrong(f"answers {answer.status}", at)
            return size, digest.hexdigest(), at
        raise Wrong("redirects too often", at)


def file_digest(path):
    digest = hashlib.sha256()
    with open(path, "rb") as file:
        while block := file.read(BLOCK):
            digest.update(block)
    return digest.hexdigest()


def pairs(local, address):
    if not local.is_dir():
        return [(local, address)]
    return [(file, f"{address.rstrip('/')}/{urllib.parse.quote(file.relative_to(local).as_posix())}") for file in sorted(local.rglob("*")) if file.is_file()]


def check(reader, local, url):
    try:
        size, digest, at = reader.get(url)
    except (OSError, http.client.HTTPException) as error:
        raise Wrong(f"gave no whole answer ({type(error).__name__})", url) from error
    if size != os.path.getsize(local):
        raise Wrong(f"has {size} bytes, not {os.path.getsize(local)}", at)
    if digest != file_digest(local):
        raise Wrong("has other content", at)


def wrong_answers(wanted, wait=0, pause=5):
    """[(address, why, address that answered)] of everything that is still wrong after `wait` seconds."""
    every = []
    reader, end = Reader(every), time.monotonic() + wait
    left, found = list(wanted), []
    with concurrent.futures.ThreadPoolExecutor(AT_ONCE) as pool:
        while left:
            def one(pair):
                try:
                    check(reader, *pair)
                    return None
                except Wrong as error:
                    return (pair, str(error), error.at)
            found = [answer for answer in pool.map(one, left) if answer]
            left = [pair for pair, _why, _at in found]
            if not left or time.monotonic() >= end:
                break
            time.sleep(pause)
    for connections in every:
        for connection in connections.values():
            connection.close()
    return [(pair[1], why, at) for pair, why, at in found]


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("what", nargs="+", metavar="local address")
    parser.add_argument("--wait", type=float, default=0, help="keep asking this many seconds")
    args = parser.parse_args(argv)
    if len(args.what) % 2:
        parser.error("every local file needs its address")
    wanted = []
    for local, address in zip(args.what[::2], args.what[1::2]):
        if not Path(local).exists():
            parser.error(f"no such file: {local}")
        wanted += pairs(Path(local), address)
    if not wanted:
        parser.error("nothing to compare")
    wrong = wrong_answers(wanted, args.wait)
    for url, why, at in wrong[:50]:
        sys.stderr.write(f"WRONG {url} {why}{'' if at == url else f' (from {at})'}\n")
    if wrong:
        sys.stderr.write(f"{len(wrong)} of {len(wanted)} published files are not what was uploaded. Is a file there and its address still wrong, "
                         "clear that address: scripts/clear-download-cache.py <address>...\n")
        return 1
    sys.stdout.write(f"{len(wanted)} published files read back, all as uploaded\n")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
