#!/usr/bin/env python3
"""Fail on a shipped program that listens on every address of the computer.

firewall-and-supernet-routing-policy.md "Inbound": listen on 127.0.0.1, a unix socket or one
named address. A listener that must take every address is named in ALLOWED with its reason."""
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
SHIPPED = ("mkosi.extra/", "subsystems/")
NOT_SHIPPED = re.compile(r"node_modules/|/vendor/|/tests?/|\.test\.|^subsystems/mesh/(deploy|portal)|^subsystems/mesh-spike/")
SUFFIXES = {".js", ".mjs", ".ts", ".py", ".rs", ".service", ".socket", ".sh", ".conf", ".container", ""}
ANY = r"""(?:0\.0\.0\.0|\[?::\]?|\*)"""
LISTENS = re.compile("|".join((
    rf"""(?:HTTPServer|TCPServer|UDPServer|create_server|start_server|\.bind)\(\s*\(?\s*["']{ANY}?["']""",
    rf"""(?:listen|bind)\([^)\n]*["'`]{ANY}(?::\d+)?["'`]""",
    rf"""\b(?:host|hostname|address)\s*[:=]\s*["']{ANY}["']""",
    rf"""(?:tcp|udp):{ANY}:""",
    r"""\?\s*["'](?:0\.0\.0\.0|\[?::\]?)["']\s*:""",   # chosen by a condition: `open ? "0.0.0.0" : "127.0.0.1"`
    r"""\?[^?:\n]*["'][^"'\n]*["']\s*:\s*["'](?:0\.0\.0\.0|\[?::\]?)["']""",   # and the other way round
    rf"""^\s*Listen(?:Stream|Datagram)=\s*(?:\d+|{ANY}:\d+)\s*$""",
    r"""\b(?:Ipv[46]Addr::UNSPECIFIED|INADDR_ANY)\b""",
)), re.M)
# file: reason
ALLOWED = {
    "subsystems/web-runtime/apps/system-ui-server/src/server/services/machines/providers/IncusProvider.js":
        "a port of a system container that a person opened to the network; without that choice it is for this computer only",
    "subsystems/web-runtime/apps/machines/src/server/services/machines/providers/PodmanProvider.js":
        "a port of a container that a person opened to the network; without that choice it is for this computer only",
}


def findings(text):
    return [(text.count("\n", 0, m.start()) + 1, m.group(0).strip()) for m in LISTENS.finditer(text)]


def main():
    tracked = subprocess.run(["git", "ls-files", *SHIPPED], cwd=ROOT, capture_output=True, text=True, check=True).stdout.splitlines()
    bad, used = [], set()
    for name in tracked:
        path = ROOT / name
        if NOT_SHIPPED.search(name) or path.suffix not in SUFFIXES or not path.is_file():
            continue
        try:
            text = path.read_text()
        except UnicodeDecodeError:
            continue
        for line, what in findings(text):
            if name in ALLOWED:
                used.add(name)
            else:
                bad.append(f"{name}:{line}: {what}")
    bad += [f"{name}: listed in ALLOWED but listens on nothing; remove the entry" for name in ALLOWED if name not in used]
    if bad:
        sys.stderr.write("Listens on every address. Use 127.0.0.1, a unix socket or one address:\n  " + "\n  ".join(bad) + "\n")
        return 1
    sys.stdout.write("Network listeners: every listener is bound to a named address or explained.\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
