#!/usr/bin/env python3
"""Fail when a native library sits under mkosi.extra/usr/lib without licence and provenance.

mkosi.extra is copied into the image as is, so a prebuilt shared object placed there ships
with whatever (lack of) licence it came with: the unlicensed libtensorflowlite_c.so did
(TASK-631). Native code is built from pinned source by scripts/build-os.sh instead (AGENTS.md
§8, "No stale prebuilts").

A file counts as a native library when its name ends in .so / contains .so. or it starts with
the ELF magic. Each one needs a sidecar `<file>.provenance.json`:

    {"license": "<SPDX id>", "licenseFile": "<repo path of the licence text>",
     "source": "<upstream URL and version>", "sha256": "<sha256 of the file>",
     "approval": "<task id / who approved shipping this prebuilt>"}

The licence file must exist and the digest must match. Checks Git-declared files plus new,
non-ignored ones (the same inputs the image build consumes). Run by build-os.sh and sync.
"""
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCOPE = "mkosi.extra/usr/lib"
REQUIRED = ("license", "licenseFile", "source", "sha256", "approval")


def is_native_lib(path: Path) -> bool:
    if re.search(r"\.so(\.|$)", path.name):
        return True
    try:
        with path.open("rb") as f:
            return f.read(4) == b"\x7fELF"
    except OSError:
        return False


def main() -> int:
    listed = subprocess.run(
        ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", SCOPE],
        cwd=ROOT, check=True, capture_output=True,
    ).stdout.decode().split("\0")
    failures = []
    for rel in filter(None, listed):
        path = ROOT / rel
        if not path.is_file() or path.is_symlink() or rel.endswith(".provenance.json"):
            continue
        if not is_native_lib(path):
            continue
        sidecar = path.with_name(path.name + ".provenance.json")
        if not sidecar.is_file():
            failures.append(f"{rel}: native library without {sidecar.name} (licence + provenance); "
                            "build it from source in scripts/build-os.sh instead (AGENTS.md §8)")
            continue
        try:
            meta = json.loads(sidecar.read_text())
        except ValueError as e:
            failures.append(f"{sidecar.relative_to(ROOT)}: invalid JSON ({e})")
            continue
        missing = [k for k in REQUIRED if not str(meta.get(k, "")).strip()]
        if missing:
            failures.append(f"{sidecar.relative_to(ROOT)}: missing {', '.join(missing)}")
            continue
        if not (ROOT / meta["licenseFile"]).is_file():
            failures.append(f"{rel}: licence file {meta['licenseFile']} does not exist")
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        if digest != meta["sha256"]:
            failures.append(f"{rel}: sha256 {digest} does not match its provenance record")
    for f in failures:
        print(f"FAIL: {f}", file=sys.stderr)
    if failures:
        return 1
    print(f"OK: no unlicensed native library under {SCOPE}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
