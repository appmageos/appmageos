#!/usr/bin/env python3
"""No person's account is in a group without a written reason (user-home-persistence.md "Account groups").

Compares every `m` line of the image's sysusers files with account_groups.py: the live person's groups
must be exactly the declared ones, and only the services named here may be in a group whose membership
equals root. Also fails when other code writes its own list of groups for a person, or signs an account
record itself instead of with homed_record.py ("Signed account records").
"""
import pathlib
import re
import sys

ROOT = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else pathlib.Path(__file__).resolve().parents[1])
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "mkosi.extra/usr/lib/appmage/appmage_dbus_server"))
import account_groups as groups  # noqa: E402

LIVE_PERSON = "appmage"
SERVICES = {
    ("appmage-agent", "incus-admin"): "the machine agent creates and removes the VMs an operator asks for",
    ("appmage-agent", "appmage-mesh-ctl"): "the machine agent hands meshd the peers it was told about",
    ("appmage-mesh", "appmage-mesh-ctl"): "meshd owns its control socket",
}


# What mkosi makes next to the sources (git-ignored): the build tools' own system and caches, never part of the image.
GENERATED = {"mkosi.tools", "mkosi.cache", "mkosi.output", "mkosi.workspace", "mkosi.builddir", "mkosi.pkgcache"}


def members(tree):
    for path in sorted(tree.glob("mkosi.*/**/usr/lib/sysusers.d/*.conf")):
        if path.relative_to(tree).parts[0] in GENERATED:
            continue
        for number, line in enumerate(path.read_text().splitlines(), 1):
            fields = line.split()
            if len(fields) >= 3 and fields[0] == "m":
                yield f"{path.relative_to(tree)}:{number}", fields[1], fields[2]


def problems(tree):
    found, live = [], set()
    allowed = set(groups.groups_for(True))
    for where, account, group in members(tree):
        if account == LIVE_PERSON:
            live.add(group)
            if group not in allowed:
                found.append(f"{where}: {account} is put in {group}, which has no reason in account_groups.py")
        elif group in groups.REFUSED_GROUPS and (account, group) not in SERVICES:
            found.append(f"{where}: the service {account} is put in {group}; name it with a reason in {pathlib.Path(__file__).name}")
    if overlap := groups.REFUSED_GROUPS & allowed:
        found.append(f"account_groups.py: {', '.join(sorted(overlap))} is both given and refused")
    for path in sorted((tree / "mkosi.extra/usr/lib/appmage").rglob("*")):
        if path.name in ("account_groups.py", "migrate-classic-user-to-homed", "appmage-userctl") or not path.is_file() or b"\0" in path.read_bytes()[:2048]:
            continue
        for number, line in enumerate(path.read_text(errors="replace").splitlines(), 1):
            if re.search(r"memberOf\W+\[\s*[\"']|\b(?:usermod|gpasswd|adduser)\b[^#]*[\"' ](?:-a?G|-a)\b", line):
                found.append(f"{path.relative_to(tree)}:{number}: gives groups to an account outside account_groups.py")
        text = path.read_text(errors="replace")
        if path.name != "homed_record.py" and "local.private" in text and re.search(r"[\"' ]-sign\b", text):
            found.append(f"{path.relative_to(tree)}: signs an account record; only homed_record.py may")
    return found


if __name__ == "__main__":
    result = problems(ROOT)
    sys.stdout.write("\n".join(result) + "\n" if result else "Account groups: every group of a person has a reason.\n")
    sys.exit(bool(result))
