#!/usr/bin/env python3
"""Record every explicitly staged image object for provenance review."""

import hashlib
import json
import os
import pathlib
import stat
import subprocess
import sys


def digest(path):
    value = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            value.update(chunk)
    return value.hexdigest()


def main():
    if len(sys.argv) != 4:
        raise SystemExit("usage: generate-build-manifest.py <profile> <tree> <output>")
    profile, tree_value, output_value = sys.argv[1:]
    tree = pathlib.Path(tree_value).resolve()
    output = pathlib.Path(output_value)
    objects = []
    for path in sorted(tree.rglob("*")):
        metadata = path.lstat()
        record = {
            "path": path.relative_to(tree).as_posix(),
            "mode": stat.S_IMODE(metadata.st_mode),
            "uid": metadata.st_uid,
            "gid": metadata.st_gid,
        }
        if path.is_symlink():
            record.update(type="symlink", target=os.readlink(path))
        elif path.is_dir():
            record.update(type="directory")
        elif path.is_file():
            record.update(type="file", sha256=digest(path), size=metadata.st_size)
        else:
            raise SystemExit(f"unsupported staged object: {path}")
        objects.append(record)
    document = {
        "schemaVersion": 1,
        "profile": profile,
        "gitCommit": subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip(),
        "objects": objects,
    }
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = output.with_suffix(output.suffix + ".tmp")
    temporary.write_text(json.dumps(document, sort_keys=True, separators=(",", ":")) + "\n")
    os.replace(temporary, output)


if __name__ == "__main__":
    main()
