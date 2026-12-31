#!/usr/bin/env python3
"""A folder or file that others reach gets its mode from appmage_modes.py, not from mkdir() or open().

Most of root's programs run with UMask=0077, which removes what such a mode grants to others. Reads every Python program
in mkosi.extra/usr/lib/appmage and refuses:

- a mode for the group or others (or one that isn't a plain number) in mkdir, makedirs, mkfifo, touch or os.open;
- a mkdir or makedirs that states no mode, so nobody has to know the umask;
- a system unit of ours without UMask=, or with one other than 0077 and no reason on the line above (``# umask: <why>``).

A program with a umask of its own, or one that sets the mode right after, says so on that line or the one above:

    # shared-mode: <why this is right>

Runs in the build, in ``just sync`` and in ``scripts/test-all.sh``.
"""
import ast
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
SOURCE = ROOT / "mkosi.extra/usr/lib/appmage"
HELPER = "appmage_modes.py"
UNITS = ("mkosi.extra/usr/lib/systemd/system", "mkosi.extra/etc/systemd/system", "mkosi.initrd.include/mkosi.extra/usr/lib/systemd/system",
         "subsystems/web-runtime/apps/user-session-server/systemd", "subsystems/web-runtime/apps/machine-agent")
INSTALLER = "scripts/install-user-session-server.sh"  # says which units belong to the person's own manager
REASON = re.compile(r"#\s*shared-mode:\s*\S.{9,}")
MODE_PLACE = {"mkdir": 1, "makedirs": 1, "mkfifo": 1, "open": 2}  # in os.<name>(...)


def stated(node):
    """(is it a creation, the mode's node or None)."""
    if not isinstance(node.func, ast.Attribute):
        return False, None
    name = node.func.attr
    of_os = isinstance(node.func.value, ast.Name) and node.func.value.id == "os"
    if name == "open":
        if not of_os or "O_CREAT" not in ast.unparse(node):
            return False, None
    elif name not in ("mkdir", "makedirs", "mkfifo", "touch"):
        return False, None
    given = next((k.value for k in node.keywords if k.arg == "mode"), None)
    place = MODE_PLACE.get(name) if of_os else 0  # pathlib: path.mkdir(mode)
    if given is None and place is not None and len(node.args) > place:
        given = node.args[place]
    return True, given


def problems_in(text, name):
    if name == HELPER:
        return []
    lines, found = text.splitlines(), []
    for node in ast.walk(ast.parse(text)):
        if not isinstance(node, ast.Call):
            continue
        creates, mode = stated(node)
        if not creates or REASON.search("\n".join(lines[max(0, node.lineno - 2):node.end_lineno])):
            continue
        if mode is None:
            if node.func.attr in ("mkdir", "makedirs"):
                found.append(f"{name}:{node.lineno}: a folder without a stated mode")
        elif not (isinstance(mode, ast.Constant) and isinstance(mode.value, int) and not mode.value & 0o077):
            found.append(f"{name}:{node.lineno}: mode {ast.unparse(mode)} is cut by the umask; use appmage_modes")
    return found


def unit_problem(text):
    """What is wrong with a system unit's umask, or None."""
    if not re.search(r"^Exec\w*=", text, re.M) or "[D-BUS Service]" in text:
        return None
    given = re.search(r"^(.*)\nUMask=(\d+)$", text, re.M)
    if not given:
        return "no UMask="
    if given[2] != "0077" and not re.match(r"#\s*umask:\s*\S.{9,}", given[1]):
        return f"UMask={given[2]} without a reason (# umask: ...)"
    return None


def check_units(root=ROOT):
    installer = root / INSTALLER
    persons = set(re.findall(r"/systemd/([\w@.-]+\.service)\"\s+\S*/systemd/user/", installer.read_text())) if installer.is_file() else set()
    return [f"{path.relative_to(root)}: {problem}" for place in UNITS for path in sorted((root / place).glob("*.service"))
            if not path.is_symlink() and path.name not in persons and (problem := unit_problem(path.read_text()))]


def check(source=SOURCE):
    found = []
    for path in sorted(source.rglob("*")):
        if path.is_symlink() or not path.is_file():
            continue
        data = path.read_bytes()
        if path.suffix == ".py" or (data.startswith(b"#!") and b"python" in data.split(b"\n", 1)[0]):
            found += problems_in(data.decode(), str(path.relative_to(source)))
    return found


if __name__ == "__main__":
    wrong = check() + check_units()
    for problem in wrong:
        sys.stderr.write(f"{problem}\n")
    if wrong:
        sys.exit(1)
    sys.stdout.write("Shared modes: every folder and file others reach sets its mode whatever the umask is.\n")
