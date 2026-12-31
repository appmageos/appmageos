#!/usr/bin/env python3
"""Known security faults in the packages of an image, by Arch Linux's published advisories (security.archlinux.org).

    check-package-advisories.py <image>.packages.tsv [--advisories <all.json>]

Names every package with an open advisory, or one fixed only in a later version than the image has. A high or critical one
needs a decision with a reason and a source in scripts/package-advisory-decisions.json, or this fails. A decision holds for
the faults it names, from the version it names ("from", when an upstream version fixed them). Without a usable answer it fails; it never says
"nothing found" then. Arch's tracker is not complete, so a clean result doesn't prove that no fault is known: the release
workflow (project/workflows/release.md) also looks at what changed since the snapshot.
"""
import argparse
import json
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts/lib"))
from arch_version import compare  # noqa: E402

URL = "https://security.archlinux.org/issues/all.json"
DECISIONS = ROOT / "scripts/package-advisory-decisions.json"
SERIOUS = ("Critical", "High")


def older(version, other):
    return compare(version, other) < 0


def packages(path):
    text = path.read_text()
    lines = [line.split("\t") for line in text.splitlines() if line and not line.startswith("#")]
    count = re.search(r"\((\d+) packages\)", text.partition("\n")[0])
    if not lines or any(len(line) != 6 for line in lines) or not count or int(count[1]) != len(lines):
        raise SystemExit(f"{path} is no complete package list of an image")
    return {line[0]: line[1] for line in lines}


def advisories(text):
    """The tracker keeps every advisory it ever had, so a short answer is a broken one."""
    try:
        found = json.loads(text)
        usable = len(found) > 2000 and all({"name", "packages", "status", "severity", "fixed", "issues"} <= entry.keys() for entry in found)
    except (ValueError, AttributeError, TypeError):
        usable = False
    if not usable:
        raise SystemExit("The advisories could not be read, so nothing is known about the packages.")
    return found


def concerning(installed, known):
    """[(package, version, advisory)], the serious ones first."""
    found = []
    for entry in known:
        if entry["status"] == "Not affected":
            continue
        for name in entry["packages"]:
            if name in installed and not (entry["status"] == "Fixed" and entry["fixed"] and not older(installed[name], entry["fixed"])):
                found.append((name, installed[name], entry))
    return sorted(found, key=lambda item: (item[2]["severity"] not in SERIOUS, item[0], item[2]["name"]))


def report(found, decisions):
    """(lines, number of serious ones without a decision)"""
    lines, undecided = [], 0
    for name, version, entry in found:
        decision = decisions.get(entry["name"], {})
        decided = (bool(decision.get("why") and decision.get("source")) and set(entry["issues"]) <= set(decision.get("issues", []))
                   and not older(version, decision.get("from", "0")))
        needed = entry["severity"] in SERIOUS and not decided
        undecided += needed
        mark = "DECISION NEEDED" if needed else "decided" if decided else "note"
        state = f"fixed in {entry['fixed']}" if entry["fixed"] else "open"
        lines.append(f"{mark}: {name} {version}, {entry['severity']}, {state}, {entry['name']} ({', '.join(entry['issues'])})"
                     + (f": {decision['why']}" if decided else ""))
    return lines, undecided


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("list", type=pathlib.Path)
    parser.add_argument("--advisories", type=pathlib.Path, help="a saved answer instead of asking")
    args = parser.parse_args()
    installed = packages(args.list)
    if args.advisories:
        text = args.advisories.read_text()
    else:
        text = subprocess.run(["curl", "-fsS", "--retry", "3", "-m", "120", URL], capture_output=True, text=True, check=False).stdout
    lines, undecided = report(concerning(installed, advisories(text)), json.loads(DECISIONS.read_text()))
    sys.stdout.write("\n".join([*lines, f"{len(installed)} packages, {len(lines)} with an advisory, {undecided} without a needed decision"]) + "\n")
    return 1 if undecided else 0


if __name__ == "__main__":
    sys.exit(main())
