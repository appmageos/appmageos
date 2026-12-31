#!/usr/bin/env python3
"""Capture the assembled image /etc as systemd factory data and manifest it."""

import fnmatch
import hashlib
import json
import os
import pathlib
import shutil
import stat
import sys


def preserved(relative: str, patterns) -> bool:
    return any(fnmatch.fnmatchcase(relative, pattern) for pattern in patterns)


def digest(path: pathlib.Path) -> str:
    value = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            value.update(chunk)
    return value.hexdigest()


def missing_from_image(root: pathlib.Path) -> list[str]:
    """What a live start would lack. It skips ldconfig and systemd-sysusers, because /etc comes from this image
    (appmage-etc-sync, mark_up_to_date), so the cache and every declared account must be in it."""
    def names(name):
        path = root / "etc" / name
        return {line.split(":", 1)[0] for line in path.read_text().splitlines()} if path.is_file() else set()

    missing = []
    cache = root / "etc/ld.so.cache"
    if not cache.is_file() or not cache.stat().st_size:
        missing.append("etc/ld.so.cache is missing or empty: run ldconfig before this")
    users, groups = names("passwd"), names("group")
    declared = {}
    for folder in ("usr/lib/sysusers.d", "etc/sysusers.d"):
        declared.update((path.name, path) for path in (root / folder).glob("*.conf"))
    for name, path in sorted(declared.items()):
        for line in path.read_text().splitlines():
            fields = line.split()
            if len(fields) < 2 or "%" in fields[1]:
                continue
            kind = fields[0].rstrip("!")
            if kind == "u" and fields[1] not in users:
                missing.append(f"account {fields[1]} of {name}: run systemd-sysusers before this")
            elif kind == "g" and fields[1] not in groups:
                missing.append(f"group {fields[1]} of {name}: run systemd-sysusers before this")
    return missing


def main() -> int:
    root = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else "/").resolve()
    source = root / "etc"
    factory = root / "usr/share/factory/etc"
    manifest_path = root / "usr/lib/appmage/etc-vendor-manifest.json"
    preserve_path = root / "usr/lib/appmage/etc-preserve-patterns.json"
    if not source.is_dir():
        raise SystemExit(f"missing assembled etc tree: {source}")
    missing = missing_from_image(root)
    if missing:
        raise SystemExit("the image's /etc is not complete:\n  " + "\n  ".join(missing))
    preserve_document = json.loads(preserve_path.read_text())
    if preserve_document.get("schemaVersion") != 1:
        raise SystemExit("unsupported preserve-pattern manifest")
    preserve_patterns = tuple(preserve_document["patterns"])

    shutil.rmtree(factory, ignore_errors=True)
    factory.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(source, factory, symlinks=True)
    source_root_metadata = source.stat()
    os.chown(factory, source_root_metadata.st_uid, source_root_metadata.st_gid)
    for source_path in source.rglob("*"):
        source_metadata = source_path.lstat()
        destination_path = factory / source_path.relative_to(source)
        os.chown(destination_path, source_metadata.st_uid, source_metadata.st_gid, follow_symlinks=False)

    objects = []
    for path in sorted(factory.rglob("*")):
        relative = path.relative_to(factory).as_posix()
        if preserved(relative, preserve_patterns):
            continue
        metadata = path.lstat()
        xattrs = os.listxattr(path, follow_symlinks=False)
        if xattrs:
            raise SystemExit(f"unsupported extended metadata on factory object {relative}: {', '.join(xattrs)}")
        record = {
            "path": relative,
            "mode": stat.S_IMODE(metadata.st_mode),
            "uid": metadata.st_uid,
            "gid": metadata.st_gid,
        }
        if path.is_symlink():
            record.update(type="symlink", target=os.readlink(path))
        elif path.is_dir():
            record.update(type="directory")
        elif path.is_file():
            record.update(type="file", sha256=digest(path))
        else:
            continue
        objects.append(record)

    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    manifest = {"schemaVersion": 1, "factory": "/usr/share/factory/etc", "objects": objects}
    manifest_path.write_text(json.dumps(manifest, sort_keys=True, separators=(",", ":")) + "\n")
    os.chmod(manifest_path, 0o644)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
