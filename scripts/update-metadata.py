#!/usr/bin/env python3
"""Writes the signed information installed computers check (appmage_dbus_server/signed_artifacts.py).

  update-metadata.py manifest  <out> <facts.json>     a release's manifest.json
  update-metadata.py channel   <out> <manifest.json>  the channel pointer to that manifest
  update-metadata.py refresh   <channel.json>         the same pointer with a new issue time and expiry
  update-metadata.py remaining <channel.json>         how long it is valid; fails from 30 days before the end
  update-metadata.py extension <payload.json>         adds the binding fields to a built extension's description
  update-metadata.py container <out> <version> <release-sequence> <metadata file> <rootfs file>   the description of a container image
  update-metadata.py image     <out> <profile>        /usr/lib/appmage/release.json of an image being built
  update-metadata.py sequence                         the release sequence in mkosi.release-sequence

The one place that writes these fields; scripts/test/update-metadata.test.sh compares them with what
the client requires. The caller signs the file (scripts/sign-update-manifest.sh).

A pointer is valid for APPMAGE_CHANNEL_VALID_DAYS (90), an extension and a container image for APPMAGE_EXTENSION_VALID_DAYS (400).
"""
import datetime
import hashlib
import json
import os
import pathlib
import subprocess
import sys
import time

WARN_DAYS = 30  # a third of the pointer's life: time for a person to notice, find the key and publish
ROOT = pathlib.Path(__file__).resolve().parents[1]


def moment(days=0):
    now = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(days=days)
    return now.strftime("%Y-%m-%dT%H:%M:%SZ")


def days(name, default):
    value = int(os.environ.get(name) or default)
    if not 1 <= value <= 1000:
        sys.exit(f"{name} must be between 1 and 1000 days")
    return value


def binding(kind, channel="stable"):
    return {"product": "AppMageOS", "kind": kind, "channel": channel, "profile": "release",
            "architecture": "x86_64", "issuedAt": moment()}


def sequence():
    """mkosi.release-sequence is "<version> <number>": a new version cannot be built without a new number."""
    version = (ROOT / "mkosi.version").read_text().strip()
    named, _, number = (ROOT / "mkosi.release-sequence").read_text().strip().partition(" ")
    if named != version or not number.isdigit() or int(number) < 1:
        sys.exit(f"mkosi.release-sequence must read \"{version} <number>\", with a number higher than the "
                 "last published release's (release-engineering.md, \"What the client checks\")")
    return int(number)


def new_sequence():
    """A release image needs a number above that of every other version, candidates too: a computer that runs one of them
    would otherwise call itself up to date. The numbers given so far are the history of mkosi.release-sequence."""
    number, name = sequence(), "mkosi.release-sequence"
    version = (ROOT / "mkosi.version").read_text().strip()
    git = lambda *args: subprocess.run(["git", "-C", str(ROOT), *args], capture_output=True, text=True, check=True).stdout
    try:
        if git("rev-parse", "--is-shallow-repository").strip() != "false":
            sys.exit(f"The history of {name} is cut off here, so its number can't be checked: git fetch --unshallow")
        lines = [git("show", f"{commit}:{name}") for commit in git("log", "--format=%H", "--diff-filter=AM", "--", name).split()]
    except (OSError, subprocess.CalledProcessError) as error:
        sys.exit(f"The earlier numbers of {name} can't be read from git: {getattr(error, 'stderr', '') or error}")
    given = [(int(n), v) for v, _, n in (line.strip().partition(" ") for line in lines) if n.isdigit() and v != version]
    highest = max(given, default=(0, ""))
    if number <= highest[0]:
        sys.exit(f"{name}: {version} has number {number}, but {highest[1]} already had {highest[0]}. "
                 f"Computers with {highest[1]} would never get this release: give it {highest[0] + 1} or more")
    return number


def write(path, record):
    pathlib.Path(path).write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")


def read(path):
    return json.loads(pathlib.Path(path).read_text(encoding="utf-8"))


def main(command, *args):
    if command == "manifest":
        out, facts = args[0], read(args[1])
        write(out, {"schemaVersion": 1, **binding("os-manifest", facts.pop("channel")), "publishedAt": moment(), **facts})
    elif command == "channel":
        out, manifest = args[0], read(args[1])
        write(out, {"schemaVersion": 1, **binding("os-channel", manifest["channel"]),
                    "expiresAt": moment(days("APPMAGE_CHANNEL_VALID_DAYS", 90)),
                    "releaseSequence": manifest["releaseSequence"], "version": manifest["version"],
                    "publishedAt": manifest["publishedAt"], "manifest": f"releases/{manifest['version']}/manifest.json",
                    "manifestSha256": hashlib.sha256(pathlib.Path(args[1]).read_bytes()).hexdigest()})
    elif command == "refresh":
        pointer = read(args[0])
        if pointer.get("kind") != "os-channel":
            sys.exit(f"{args[0]} is not a channel pointer of 0.3.1 or later: package the release again")
        write(args[0], {**pointer, "issuedAt": moment(),
                        "expiresAt": moment(days("APPMAGE_CHANNEL_VALID_DAYS", 90))})
    elif command == "remaining":
        try:
            pointer = read(args[0])
            end = datetime.datetime.fromisoformat(pointer["expiresAt"].replace("Z", "+00:00"))
            left = (end - datetime.datetime.now(datetime.timezone.utc)).total_seconds() / 86400
        except (ValueError, KeyError, TypeError, AttributeError):
            sys.stderr.write("This is not update information that computers of 0.3.1 or later accept.\n")
            sys.exit(2)
        line = f"Update information {pointer.get('channel')} {pointer.get('version')}: valid until {pointer['expiresAt']}"
        if left < WARN_DAYS:
            sys.exit(f"{line}, {'which has passed' if left <= 0 else f'{int(left)} days from now'}. Sign it again: "
                     f"scripts/refresh-update-channel.sh, then scripts/publish-os-update.sh {pointer.get('version')}")
        sys.stdout.write(f"{line} ({int(left)} days).\n")
    elif command == "extension":
        # Every build of an extension is newer than the last: the sequence is its publishing time.
        write(args[0], {**read(args[0]), **binding("extension"), "releaseSequence": int(time.time()),
                        "expiresAt": moment(days("APPMAGE_EXTENSION_VALID_DAYS", 400))})
    elif command == "container":
        out, version, number, *files = args
        whole, artifacts = hashlib.sha256(), {}
        for name, file in zip(("metadata", "rootfs"), map(pathlib.Path, files), strict=True):
            own = hashlib.sha256()
            with file.open("rb") as source:
                while chunk := source.read(1024 * 1024):
                    own.update(chunk)
                    whole.update(chunk)  # Incus names an image by the SHA-256 over both files, one after the other
            artifacts[name] = {"file": file.name, "sha256": own.hexdigest(), "size": file.stat().st_size}
        write(out, {"schemaVersion": 1, **binding("container-image"), "releaseSequence": int(number), "version": version,
                    "expiresAt": moment(days("APPMAGE_EXTENSION_VALID_DAYS", 400)), "fingerprint": whole.hexdigest(),
                    "artifacts": artifacts})
    elif command == "image":
        write(args[0], {"schemaVersion": 1, "product": "AppMageOS", "profile": args[1], "channel": "stable",
                        "version": (ROOT / "mkosi.version").read_text().strip(),
                        "releaseSequence": new_sequence() if args[1] == "release" else sequence(), "builtAt": moment()})
    elif command == "sequence":
        sys.stdout.write(f"{sequence()}\n")
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main(*(sys.argv[1:] or ["help"]))
