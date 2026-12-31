#!/usr/bin/env python3
"""A Box gets its network only through the program that the firewall can tell apart.

A Linux or Windows Box has no bridge: a program of the person's account carries its traffic, so the firewall knows a Box only
by the group number of that program (mkosi.extra/usr/lib/appmage/box-network/pasta). This check fails when
  - Box code starts, restarts or runs a container itself instead of startGuarded() in BoxNetwork.js;
  - a Box's network is chosen anywhere else than networkArgs() in LinuxBox.js, or is another kind than none and pasta;
  - Podman's setting for Boxes, the program, the firewall and BoxNetwork.js don't name the same places and numbers;
  - a bridge in the settings of a guest is not one of GUEST_BRIDGES (firewall.py).
"""
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
BOXES = "subsystems/web-runtime/apps/machines/src/server/services/machines/boxes"
FOLDER = "mkosi.extra/usr/lib/appmage/box-network"
FIREWALL = "mkosi.extra/usr/lib/appmage/appmage_dbus_server/firewall.py"
PANEL = "subsystems/web-runtime/apps/settings/src/client/components/panels/FirewallPanel.js"
# Podman's words for it at the beginning of any list of arguments, or after `podman` in a command.
STARTS = re.compile(r'''(?:\[\s*(?:["'`]container["'`]\s*,\s*)?["'`]|\bpodman\b["'`]?[\s,]+["'`]?(?:container\s+)?)(start|restart|run|init|unpause)\b''')
NETWORK = re.compile(r'''["'`]--net(?:work)?[=\s"'`]+([\w-]*)''')


def problems(root=ROOT):
    root = pathlib.Path(root)
    found = []
    for path in sorted((root / BOXES).rglob("*.js")):
        text = path.read_text()
        for start in STARTS.finditer(text) if path.name != "BoxNetwork.js" else ():
            number = text.count("\n", 0, start.start()) + 1
            found.append(f"{path.relative_to(root)}:{number}: `{start[1]}` of a container outside startGuarded() (BoxNetwork.js)")
        for number, line in enumerate(text.splitlines(), 1):
            for kind in NETWORK.findall(line):
                if kind != "none" and (path.name != "LinuxBox.js" or kind not in ("pasta", "slirp4netns")):
                    found.append(f"{path.relative_to(root)}:{number}: a network for a Box outside networkArgs() (LinuxBox.js): {kind or 'not readable'}")
    firewall, guard = (root / FIREWALL).read_text(), (root / BOXES / "BoxNetwork.js").read_text()
    program, setting = (root / FOLDER / "pasta").read_text(), (root / FOLDER / "containers.conf").read_text()
    installed = "/" + FOLDER.removeprefix("mkosi.extra/")
    ready = re.search(r'^BOX_READY\s*=\s*pathlib\.Path\("([^"]+)"\)', firewall, re.M)
    for place, text, needed in (
            (f"{FOLDER}/containers.conf", setting, f'helper_binaries_dir = ["{installed}"'),
            (f"{FOLDER}/pasta", program, ready and ready[1]), (f"{FOLDER}/pasta", program, "exec /usr/bin/setpriv --regid=1 --clear-groups -- /usr/bin/pasta"),
            (f"{BOXES}/BoxNetwork.js", guard, ready and f'"{ready[1]}"'), (f"{BOXES}/BoxNetwork.js", guard, f'"{installed}"'),
            (f"{BOXES}/LinuxBox.js", (root / BOXES / "LinuxBox.js").read_text(), "boxNetworkEnvironment()"),
            (f"{FOLDER}/pasta", program, "user >= 1 && user <= 65535"), (f"{BOXES}/LinuxBox.js", (root / BOXES / "LinuxBox.js").read_text(), "await this.checkRunning("),
            (FIREWALL, firewall, "meta skuid 1-65535 meta skgid {BOX_GROUPS_FROM}-")):
        if not needed or needed not in text:
            found.append(f"{place}: expected {needed or 'BOX_READY in firewall.py'}")
    if not (root / FOLDER / "pasta").stat().st_mode & 0o111:
        found.append(f"{FOLDER}/pasta: not executable")
    bridges = re.search(r"^GUEST_BRIDGES = \(([^)]*)\)", firewall, re.M)
    known = [name.rstrip("*") for name in re.findall(r'"([^"]+)"', bridges[1])] if bridges else []
    for name in re.findall(r'"([^"]+)"', " ".join(re.findall(r"interfaces: \[([^\]]+)\]", (root / PANEL).read_text()))):
        if not name.startswith(tuple(known) or ("\0",)):
            found.append(f"{PANEL}: {name} is not in GUEST_BRIDGES (firewall.py)")
    return found


if __name__ == "__main__":
    bad = problems()
    for line in bad:
        print(line, file=sys.stderr)
    print("Box network: " + (f"{len(bad)} problems" if bad else "every Box starts behind the firewall's rules"))
    sys.exit(bool(bad))
