#!/usr/bin/env python3
"""A unit that says how the memory killer treats it also says what happens when one of its programs is ended.

systemd's default (OOMPolicy=stop) ends the whole unit then: a program in a terminal once took the session server with it,
and one web page could take the desktop shell. Run by the build, `just sync` and scripts/test-all.sh.
"""
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
FOLDERS = ("mkosi.extra", "subsystems")
PROTECTED = re.compile(r"^(OOMScoreAdjust|ManagedOOMPreference)=", re.M)
SAYS = re.compile(r"^OOMPolicy=(continue|stop|kill)\s*$", re.M)


def units(root):
    """Every service file and drop-in of ours."""
    for folder in FOLDERS:
        for path in sorted((root / folder).rglob("*")):
            if "node_modules" in path.parts or "target" in path.parts or path.is_symlink() or not path.is_file():
                continue
            if path.suffix == ".service" or (path.suffix == ".conf" and path.parent.name.endswith(".service.d")):
                yield path


def problems(root=ROOT):
    return [f"{path.relative_to(root)}: add OOMPolicy= (continue, unless the unit is useless without the program that was ended)"
            for path in units(root) if PROTECTED.search(text := path.read_text()) and not SAYS.search(text)]


if __name__ == "__main__":
    found = problems()
    for problem in found:
        print(f"check-oom-policy: {problem}", file=sys.stderr)
    if not found:
        print("check-oom-policy: every unit with a memory score says what happens when one of its programs is ended.")
    sys.exit(1 if found else 0)
