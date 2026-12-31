#!/usr/bin/env python3
"""The gate for downloads of the build and its tools (scripts/check-build-downloads.py)."""
import importlib.util
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("build_downloads", ROOT / "scripts/check-build-downloads.py")
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)

BAD = (
    "curl -fsSL https://x.org/a.sh | bash -s -- --to /usr/local/bin",
    "curl -fsSL https://x.org/a.sh -o /tmp/a.sh\nsudo sh /tmp/a.sh",
    'curl -sSL "https://x.org/$NEWEST" \\\n  -o /tmp/keyring.pkg.tar.zst\ntar -xf /tmp/keyring.pkg.tar.zst',
    "wget -qO out https://x.org/a",
    "git clone --depth 1 https://x.org/a.git src",
    "cargo install just",
    "npm install playwright-core@1.2.3",
    "docker run -d ghcr.io/x/y:latest",
    "cargo build --release",
    "docker run --rm builder bash -c 'cargo test'",
    "[[ $crate == x ]] && features=(--locked)",
    "cargo clippy --all-targets && cargo test --locked",
)
GOOD = (
    'curl -o a.tar https://x.org/a.tar\necho "$SHA  a.tar" | sha256sum -c -',
    "# verified-by: verify() in the caller checks the signature\ncurl -o a.tar https://x.org/a.tar",
    "curl -sf http://127.0.0.1:80/health >/dev/null 2>&1",
    "curl -sfI https://x.org/ >/dev/null",
    'git clone "$PWD" copy',
    "cargo build --release --locked",
    "# cargo build needs a toolchain",
    'echo "run cargo build"',
)


class Gate(unittest.TestCase):
    def test_unchecked_downloads_are_named(self):
        for text in BAD:
            with self.subTest(text):
                self.assertEqual(len(check.problems(text, "a.sh")), 1)

    def test_checked_and_explained_ones_pass(self):
        for text in GOOD:
            with self.subTest(text):
                self.assertEqual(check.problems(text, "a.sh"), [])

    def test_a_reason_must_say_something(self):
        self.assertTrue(check.problems("# unsigned-download: ok\ncargo install just", "a.sh"))

    def test_a_check_far_away_does_not_count(self):
        self.assertTrue(check.problems("curl -o a https://x.org/a\n" + "true\n" * 30 + "sha256sum -c sums", "a.sh"))

    def test_base_images(self):
        pinned = "FROM archlinux@sha256:" + "a" * 64
        self.assertEqual(check.problems(pinned + " AS base\nFROM base\nFROM scratch\n", "Dockerfile"), [])
        self.assertEqual(len(check.problems("FROM debian:trixie\n", "Dockerfile.build")), 1)
        self.assertEqual(check.problems("FROM messages m WHERE 1\n", "a.sh"), [])

    def test_the_repository_passes(self):
        self.assertEqual(check.main(), 0)


if __name__ == "__main__":
    unittest.main()
