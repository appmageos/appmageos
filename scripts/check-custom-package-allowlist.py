#!/usr/bin/env python3
"""Refuse an image build that would pick up an unreviewed custom package.

mkosi.conf's PackageDirectories=.runtime/custom-packages makes every package
file in that directory an image input, and pacman prefers it over the pinned
mirror. Only files pinned in mkosi.custom-packages/image-allowlist.json (file
name, package name, version, sha256) may be there when an image is built.
Spec: project/docs/architecture/specs/image-size-and-partition-layout.md §7.
"""
import hashlib
import json
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]


def pkginfo(path):
    text = subprocess.run(["tar", "--zstd", "-xOf", str(path), ".PKGINFO"],
                          check=True, capture_output=True, text=True).stdout
    fields = {}
    for line in text.splitlines():
        if " = " in line:
            key, value = line.split(" = ", 1)
            fields.setdefault(key, value)
    return fields


def problems(directory, allowlist):
    directory = Path(directory)
    if not directory.exists():
        return [f"{entry['file']}: required by mkosi.conf but missing; run just build-custom-package {entry['name']}"
                for entry in allowlist["packages"] if entry.get("required")]
    if directory.is_symlink():
        return [f"{directory} is a symlink"]
    allowed = {entry["file"]: entry for entry in allowlist["packages"]}
    found = [f"{entry['file']}: required by mkosi.conf but missing; run just build-custom-package {entry['name']}"
             for entry in allowlist["packages"] if entry.get("required") and not (directory / entry["file"]).is_file()]
    for path in sorted(directory.iterdir()):
        name = path.name
        if name.startswith(".") or name.endswith(".sig"):
            continue
        entry = allowed.get(name)
        if not entry:
            found.append(f"{name}: not in mkosi.custom-packages/image-allowlist.json")
            continue
        if path.is_symlink() or not path.is_file():
            found.append(f"{name}: not a regular file")
            continue
        with path.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        if digest != entry["sha256"]:
            found.append(f"{name}: sha256 {digest} does not match the allowlist")
            continue
        info = pkginfo(path)
        if info.get("pkgname") != entry["name"] or info.get("pkgver") != entry["version"]:
            found.append(f"{name}: .PKGINFO says {info.get('pkgname')} {info.get('pkgver')}, "
                         f"allowlist says {entry['name']} {entry['version']}")
    return found


def main():
    allowlist = json.loads((REPO / "mkosi.custom-packages/image-allowlist.json").read_text())
    directory = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(".runtime/custom-packages")
    found = problems(directory, allowlist)
    if found:
        print("Build refused: unreviewed custom packages would enter the image:", file=sys.stderr)
        for line in found:
            print(f"  {line}", file=sys.stderr)
        print("Move them out of the directory, or get the package approved and pinned in the allowlist.",
              file=sys.stderr)
        sys.exit(1)
    print(f"OK: custom packages match the image allowlist ({directory}).")


if __name__ == "__main__":
    main()
