#!/usr/bin/env python3
"""Compares which units start on two computers: one that updated to a release and one it was installed on.

    enabled-units.py --list                      on the computer: every link that starts a unit, and every masked unit
    enabled-units.py <updated.txt> <fresh.txt>   the differences; exit 1 when there are any
"""
import os
import re
import sys

PLACES = ("/etc/systemd", "/usr/lib/systemd")


def listing():
    lines = []
    for place in PLACES:
        for manager in ("system", "user"):
            folder = f"{place}/{manager}"
            for name in sorted(os.listdir(folder)) if os.path.isdir(folder) else []:
                path = f"{folder}/{name}"
                if name.endswith((".wants", ".requires")) and os.path.isdir(path):
                    lines += [f"{path}/{unit}" for unit in sorted(os.listdir(path))]
                elif os.path.islink(path) and os.readlink(path) == "/dev/null":
                    lines.append(f"masked {path}")
    return lines


def what_starts(text):
    """{"system graphical.target.wants/a.service", …}: a link means the same in /etc and in /usr/lib."""
    found = set()
    for line in text.splitlines():
        match = re.fullmatch(r"(masked )?(?:/etc|/usr/lib)/systemd/(system|user)/(\S+)", line.strip())
        if match and (match[1] or "/" in match[3]):
            found.add(f"{match[2]} {match[1] or ''}{match[3]}")
    return found


def differences(updated, fresh):
    one, other = what_starts(updated), what_starts(fresh)
    if not one or not other:
        raise SystemExit("one of the computers gave no list of its units")
    return [f"only on the fresh computer: {name}" for name in sorted(other - one)] + [f"only on the updated computer: {name}" for name in sorted(one - other)]


if __name__ == "__main__":
    if sys.argv[1:] == ["--list"]:
        sys.stdout.write("\n".join(listing()) + "\n")
    elif len(sys.argv) == 3:
        with open(sys.argv[1], encoding="utf-8") as a, open(sys.argv[2], encoding="utf-8") as b:
            wrong = differences(a.read(), b.read())
        for line in wrong:
            sys.stderr.write(line + "\n")
        sys.exit(1 if wrong else 0)
    else:
        raise SystemExit(__doc__)
