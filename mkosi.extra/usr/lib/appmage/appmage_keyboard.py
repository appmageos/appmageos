#!/usr/bin/env python3
"""The system keyboard (the layout the installer chose) for the login screen and new sessions.

Task: TASK-897. Spec: project/docs/architecture/specs/first-run-experience-and-connectivity.md §5.

The installer writes the chosen XKB layout and variant as the system's keyboard
(`localectl set-x11-keymap`, appmage-firstboot and the portable setup). localed keeps it in
/etc/vconsole.conf (XKBLAYOUT=, XKBVARIANT=) and /etc/X11/xorg.conf.d/00-keyboard.conf; both are
the machine's own files, kept by appmage-etc-sync. Two users read it:

- start-login-shell, as the greeter, before the login screen's compositor starts:
  `--greeter-config BASE TARGET` writes BASE with the system layout to TARGET and prints TARGET, or
  prints nothing when the layout is BASE's own. Then the login screen starts with BASE. Every
  problem means "nothing", never an error: nothing here can stop the login screen.
- appmage-compositor-prepare, before a person's Wayfire starts: `--session-ini INI` adds the
  system layout to INI's [input] when the person has none there, so someone who never picked a
  keyboard types with the one chosen at install. A layout already in INI is never replaced.
"""
from __future__ import annotations

import os
import pathlib
import re
import sys
import tempfile

VCONSOLE = pathlib.Path("/etc/vconsole.conf")
XORG_KEYBOARD = pathlib.Path("/etc/X11/xorg.conf.d/00-keyboard.conf")
MAX_FILE_BYTES = 64 * 1024
LAYOUT = re.compile(r"[a-z][a-z0-9_-]{0,39}", re.ASCII)
VARIANT = re.compile(r"[A-Za-z0-9_-]{1,40}", re.ASCII)


def _read(path):
    try:
        with open(path, "rb") as source:
            raw = source.read(MAX_FILE_BYTES + 1)
        return raw.decode("utf-8") if len(raw) <= MAX_FILE_BYTES else ""
    except (OSError, UnicodeDecodeError):
        return ""


def _first(value, pattern):
    """The first entry of a comma list ("us,de" -> "us") when it is a code, else ""."""
    first = str(value or "").strip().strip("\"'").split(",")[0].strip()
    return first if pattern.fullmatch(first) else ""


def system_layout(vconsole=VCONSOLE, xorg=XORG_KEYBOARD):
    """(layout, variant) of the system keyboard; ("", "") when unknown."""
    text = _read(vconsole)
    values = dict(re.findall(r"^\s*(XKBLAYOUT|XKBVARIANT)\s*=\s*(.*?)\s*$", text, re.M))
    layout = _first(values.get("XKBLAYOUT"), LAYOUT)
    if layout:
        return layout, _first(values.get("XKBVARIANT"), VARIANT)
    text = _read(xorg)
    options = dict(re.findall(r'^\s*Option\s+"(XkbLayout|XkbVariant)"\s+"([^"]*)"', text, re.M))
    layout = _first(options.get("XkbLayout"), LAYOUT)
    return (layout, _first(options.get("XkbVariant"), VARIANT)) if layout else ("", "")


def _input_span(lines):
    """(start, end) of the [input] body, or None."""
    start = None
    for index, line in enumerate(lines):
        head = re.match(r"^\s*\[(.+)\]\s*$", line)
        if not head:
            continue
        if start is not None:
            return start, index
        if head.group(1).strip() == "input":
            start = index + 1
    return (start, len(lines)) if start is not None else None


def ini_layout(text):
    """(layout, variant) set in a Wayfire config's [input]; ("", "") when none."""
    lines = text.split("\n")
    span = _input_span(lines)
    found = {}
    for line in lines[span[0]:span[1]] if span else []:
        match = re.match(r"^\s*(xkb_layout|xkb_variant)\s*=\s*(.*?)\s*$", line)
        if match:
            found[match.group(1)] = match.group(2)
    return found.get("xkb_layout", ""), found.get("xkb_variant", "")


def with_layout(text, layout, variant=""):
    """TEXT with [input] xkb_layout = LAYOUT and xkb_variant = VARIANT (left out when none)."""
    lines = text.split("\n")
    wanted = [f"xkb_layout = {layout}"] + ([f"xkb_variant = {variant}"] if variant else [])
    span = _input_span(lines)
    if span is None:
        while lines and not lines[-1].strip():
            lines.pop()
        return "\n".join(lines + ([""] if lines else []) + ["[input]"] + wanted + [""])
    start, end = span
    body = [line for line in lines[start:end] if not re.match(r"^\s*xkb_(layout|variant)\s*=", line)]
    return "\n".join(lines[:start] + wanted + body + lines[end:])


def _replace(path, text, like=None):
    path = pathlib.Path(path)
    descriptor, temporary = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as output:
            output.write(text)
        if like is not None:
            st = os.stat(like)
            os.chmod(temporary, st.st_mode & 0o777)
            if os.geteuid() == 0:
                os.chown(temporary, st.st_uid, st.st_gid)  # never hand a person's file to root
        else:
            os.chmod(temporary, 0o644)
        os.replace(temporary, path)
    finally:
        pathlib.Path(temporary).unlink(missing_ok=True)


def write_greeter_config(base, target, vconsole=VCONSOLE, xorg=XORG_KEYBOARD):
    """Write BASE with the system layout to TARGET; False when BASE already has it (or it is unknown)."""
    layout, variant = system_layout(vconsole, xorg)
    if not layout:
        return False
    text = pathlib.Path(base).read_text(encoding="utf-8")
    if ini_layout(text) == (layout, variant):
        return False
    target = pathlib.Path(target)
    target.parent.mkdir(parents=True, exist_ok=True)
    _replace(target, with_layout(text, layout, variant))
    return True


def prepare_session_ini(ini, vconsole=VCONSOLE, xorg=XORG_KEYBOARD):
    """Add the system layout to a person's wayfire.ini when it has none; True when it changed."""
    ini = pathlib.Path(ini)
    if not ini.is_file():
        return False
    text = ini.read_text(encoding="utf-8")
    if ini_layout(text)[0]:
        return False  # the person's own keyboard
    layout, variant = system_layout(vconsole, xorg)
    if not layout:
        return False
    _replace(ini, with_layout(text, layout, variant), like=ini)
    return True


def main(argv):
    try:
        if len(argv) == 3 and argv[0] == "--greeter-config":
            if write_greeter_config(argv[1], argv[2]):
                sys.stdout.write(f"{argv[2]}\n")
            return 0
        if len(argv) == 2 and argv[0] == "--session-ini":
            prepare_session_ini(argv[1])
            return 0
    except Exception as error:  # noqa: BLE001 - the login screen and the session start whatever happens here
        sys.stderr.write(f"system keyboard not applied: {type(error).__name__}\n")
        return 0
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
