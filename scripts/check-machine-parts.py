#!/usr/bin/env python3
"""Every device that Machines can give a virtual machine has its parts in the image.

    check-machine-parts.py                 the configuration: packages named in mkosi.conf, nothing removed again (build, just sync)
    check-machine-parts.py --root <tree>   the finished tree: the files are there (mkosi.finalize)

The rows are MACHINE_PARTS in system-ui-server/src/server/helpers/machine-parts.js; the availability resolver reads the same
ones. A device that the code hands to the engine and that is explained neither by a row nor in ENGINE_OWN fails too. Security
chips and USB devices were once offered in the window while no image had what they need.
"""
import argparse
import fnmatch
import os
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
SERVER = "subsystems/web-runtime/apps/system-ui-server/src/server"
PARTS = f"{SERVER}/helpers/machine-parts.js"
# The code that writes devices and settings of an instance.
SOURCES = (f"{SERVER}/services/machines/providers", "subsystems/web-runtime/apps/machines/src/server/services/machines")

# What the code hands to the engine -> the row that explains it.
NEEDS = {
    "device tpm": "machineTpm",
    "device usb": "machineUsb",
    "setting security.secureboot": "machineSecureBoot",
    "driver virtio-vga-gl": "machineGraphics",
    "display egl-headless": "machineScreen",
}
# Devices that need nothing beyond the engine itself, or a package that no switch depends on.
ENGINE_OWN = {
    "device disk": ("virtiofsd", "/usr/lib/virtiofsd"),   # a shared folder; without it incus uses the slower 9p
    "device proxy": None,
    "device nic": None,
    "device gpu": None,
}
INCUS_DEVICES = "nic|disk|unix-char|unix-block|unix-hotplug|usb|gpu|infiniband|proxy|tpm|pci"
USED = (
    ("device", re.compile(rf'\btype:\s*"({INCUS_DEVICES})"')),
    ("setting", re.compile(r'config\["(security\.secureboot)"\]\s*=')),
    ("driver", re.compile(r'\bdriver\s*=\s*"([\w-]+)"')),
    ("display", re.compile(r"-display ([a-z][\w-]*),")),
)


def parts(text):
    """{name: (package, file)} of MACHINE_PARTS."""
    return {name: (package, file) for name, package, file in re.findall(r'^\s*(\w+): \{ package: "([^"]+)", file: "([^"]+)"', text, re.M)}


def used(sources):
    """{"device tpm": "path", ...}: what the code can hand to the engine, and where."""
    found = {}
    for path, text in sources.items():
        for kind, pattern in USED:
            for value in pattern.findall(text):
                found.setdefault(f"{kind} {value}", path)
    return found


def setting(config, key):
    """The values of a multi-line KEY= of mkosi.conf."""
    values, inside = [], False
    for line in config.splitlines():
        if re.match(r"\S", line) and not line.startswith("#"):
            inside = line.startswith(f"{key}=")
            line = line.partition("=")[2] if inside else ""
        if inside and line.strip() and not line.strip().startswith("#"):
            values.append(line.strip())
    return values


def problems(rows, found, config):
    packages, removed = set(setting(config, "Packages")), setting(config, "RemoveFiles")
    out = [] if rows else [f"{PARTS} has no rows that this check can read"]
    for what, where in sorted(found.items()):
        if what not in ENGINE_OWN and NEEDS.get(what) not in rows:
            out.append(f"{where} uses {what}: add what it needs to {PARTS}, or say in ENGINE_OWN that it needs nothing")
    needed = [*rows.values(), *(own for what, own in ENGINE_OWN.items() if own and what in found)]
    for package, file in needed:
        if package not in packages:
            out.append(f"{package} is not in Packages= of mkosi.conf, and Machines needs its {file}")
        for pattern in removed:
            if fnmatch.fnmatch(file, pattern) or file.startswith(pattern.rstrip("/") + "/"):
                out.append(f"RemoveFiles= of mkosi.conf takes {file} away ({pattern}), and Machines needs it")
    return out


def missing(rows, tree):
    needed = [*rows.values(), *(own for own in ENGINE_OWN.values() if own)]
    return [f"{file} ({package}) is not in the image, and Machines needs it" for package, file in needed
            if not (pathlib.Path(tree) / file.lstrip("/")).is_file()]


def sources(root=ROOT):
    return {str(path.relative_to(root)): path.read_text() for folder in SOURCES for path in sorted((root / folder).rglob("*.js"))}


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--root", help="a finished image tree")
    tree = parser.parse_args().root
    rows = parts((ROOT / PARTS).read_text())
    if tree and (os.environ.get("SUBIMAGE") or not os.environ.get("IMAGE_ID", "appmageos").startswith("appmageos")):
        return 0   # the initrd and other subimages run no machines
    found = missing(rows, tree) if tree else problems(rows, used(sources()), (ROOT / "mkosi.conf").read_text())
    for problem in found:
        print(f"check-machine-parts: {problem}", file=sys.stderr)
    if not found:
        print(f"check-machine-parts: {len(rows)} parts of virtual machines are {'in the image tree' if tree else 'named for the image'}.")
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main())
