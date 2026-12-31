#!/usr/bin/env python3
"""The keyboard layouts of this computer: the login screen's, a new session's, and what every list needs.

Task: TASK-897. Spec: project/docs/architecture/specs/first-run-experience-and-connectivity.md §5.

The installer writes the chosen XKB layout and variant as the system's keyboard
(`localectl set-x11-keymap`, appmage-firstboot and the portable setup). localed keeps it in
/etc/vconsole.conf (XKBLAYOUT=, XKBVARIANT=) and /etc/X11/xorg.conf.d/00-keyboard.conf; both are
the machine's own files, kept by appmage-etc-sync. Two users read it:

- start-login-shell, as the greeter, before the login screen's compositor starts:
  `--greeter-config BASE TARGET` writes BASE with the system layouts to TARGET and prints TARGET, or
  prints nothing when they are BASE's own. Then the login screen starts with BASE. Every
  problem means "nothing", never an error: nothing here can stop the login screen.
- appmage-compositor-prepare, before a person's Wayfire starts: `--session-ini INI` adds the
  system layouts to INI's [input] when the person has none there, so someone who never picked a
  keyboard types with the one chosen at install. A layout already in INI is never replaced.

Nobody may be locked out by their keyboard, so every list has a layout that types a-z: user names,
computer names and commands need those letters (complete()). Whether a layout does is asked of
libxkbcommon, the library the compositor itself uses, never of a list kept here. With several
layouts the key that switches is an xkb option (`grp:`) in the same [input] section. The login
screen starts with the Latin one, because names and passwords are typed there.

`--complete LAYOUTS VARIANTS [KEY]` prints the same for the settings (KeyboardLayout.js), as JSON:
{"layouts": [{"layout", "variant", "known", "latin"}], "options": "grp:..."}.
"""
from __future__ import annotations

import ctypes
import json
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
MAX_LAYOUTS = 4  # what an xkb keymap can hold
LATIN_LAYOUT = ("us", "")
# The keys that can switch the layout: the settings' name for each -> the xkb option.
SWITCH_KEYS = {"super-space": "grp:win_space_toggle", "alt-shift": "grp:alt_shift_toggle",
               "ctrl-shift": "grp:ctrl_shift_toggle", "caps-lock": "grp:caps_toggle"}
PLAIN_SPACES = {0, 0x20, 0xA0, 0x202F}


class _RuleNames(ctypes.Structure):
    _fields_ = [(name, ctypes.c_char_p) for name in ("rules", "model", "layout", "variant", "options")]


def _xkbcommon():
    library = ctypes.CDLL("libxkbcommon.so.0")
    pointer, number = ctypes.c_void_p, ctypes.c_uint32
    symbols = ctypes.POINTER(ctypes.POINTER(number))
    for name, result, arguments in (
            ("xkb_context_new", pointer, (ctypes.c_int,)), ("xkb_context_unref", None, (pointer,)),
            ("xkb_context_set_log_level", None, (pointer, ctypes.c_int)),
            ("xkb_keymap_new_from_names", pointer, (pointer, ctypes.POINTER(_RuleNames), ctypes.c_int)),
            ("xkb_keymap_unref", None, (pointer,)), ("xkb_keymap_min_keycode", number, (pointer,)),
            ("xkb_keymap_max_keycode", number, (pointer,)), ("xkb_keysym_to_utf32", number, (number,)),
            ("xkb_keymap_num_levels_for_key", number, (pointer, number, number)),
            ("xkb_keymap_key_get_syms_by_level", ctypes.c_int, (pointer, number, number, number, symbols))):
        function = getattr(library, name)
        function.restype, function.argtypes = result, arguments
    return library


def describe_layout(layout, variant=""):
    """What a layout can type: {"known", "latin", "space"}. `latin`: every letter a-z without a
    modifier. `space`: the space bar also types something of the language, such as the joiners of
    Persian. None when libxkbcommon cannot be asked."""
    try:
        xkb = _xkbcommon()
    except (OSError, AttributeError):
        return None
    context = xkb.xkb_context_new(0)
    if not context:
        return None
    try:
        xkb.xkb_context_set_log_level(context, 0)
        names = _RuleNames(b"evdev", b"", layout.encode(), variant.encode(), b"")
        keymap = xkb.xkb_keymap_new_from_names(context, ctypes.byref(names), 0)
        if not keymap:
            return {"known": False, "latin": False, "space": False}

        def character(key, level):
            found = ctypes.POINTER(ctypes.c_uint32)()
            count = xkb.xkb_keymap_key_get_syms_by_level(keymap, key, 0, level, ctypes.byref(found))
            return xkb.xkb_keysym_to_utf32(found[0]) if count == 1 else 0

        typed = {character(key, 0) for key in range(xkb.xkb_keymap_min_keycode(keymap), xkb.xkb_keymap_max_keycode(keymap) + 1)}
        space_bar = 57 + 8  # KEY_SPACE as an xkb key code
        spaces = {character(space_bar, level) for level in range(xkb.xkb_keymap_num_levels_for_key(keymap, space_bar, 0))}
        xkb.xkb_keymap_unref(keymap)
        return {"known": True, "latin": set(range(ord("a"), ord("z") + 1)) <= typed, "space": bool(spaces - PLAIN_SPACES)}
    finally:
        xkb.xkb_context_unref(context)


def complete(layouts, describe=describe_layout):
    """LAYOUTS without repeats and with a Latin one: `us` is added last when there is none. Their order,
    so also the first and active one, stays."""
    layouts = list(dict.fromkeys(layouts))[:MAX_LAYOUTS]
    about = [describe(*entry) for entry in layouts]
    if not layouts or any(entry is None or entry["latin"] for entry in about):
        return layouts
    return layouts[:MAX_LAYOUTS - 1] + [LATIN_LAYOUT]


def latin_first(layouts, describe=describe_layout):
    """LAYOUTS with the first Latin one in front, for a screen that asks for names and passwords."""
    for entry in layouts:
        about = describe(*entry)
        if about is None or about["latin"]:
            return [entry] + [other for other in layouts if other != entry]
    return layouts


def switch_options(options, layouts, key="", describe=describe_layout):
    """The xkb options with the key that switches between LAYOUTS: KEY (a SWITCH_KEYS name), else the
    one OPTIONS have, else Super+Space. Where the space bar types more than spaces (Persian), Super+Space
    would take those characters away, so Alt+Shift switches there. One layout needs no key."""
    kept = [option for option in str(options or "").split(",") if option.strip()]
    groups = [option for option in kept if option.strip().startswith("grp:")]
    others = [option for option in kept if option not in groups]
    if len(layouts) < 2:
        return ",".join(kept)
    if key in SWITCH_KEYS:
        groups = [SWITCH_KEYS[key]]
    elif not groups:
        space = any((describe(*entry) or {}).get("space") for entry in layouts)
        groups = [SWITCH_KEYS["alt-shift" if space else "super-space"]]
    return ",".join(others + groups)


def _read(path):
    try:
        with open(path, "rb") as source:
            raw = source.read(MAX_FILE_BYTES + 1)
        return raw.decode("utf-8") if len(raw) <= MAX_FILE_BYTES else ""
    except (OSError, UnicodeDecodeError):
        return ""


def layout_list(layouts, variants=""):
    """[(layout, variant)] of an xkb layout list and its variant list ("us,in", ",tam"); entries that are
    not codes are left out."""
    clean = lambda value: [part.strip() for part in str(value or "").strip().strip("\"'").split(",")]
    names, kinds = clean(layouts), clean(variants)
    found = []
    for index, name in enumerate(names):
        kind = kinds[index] if index < len(kinds) else ""
        if LAYOUT.fullmatch(name):
            found.append((name, kind if VARIANT.fullmatch(kind) else ""))
    return found


def system_layouts(vconsole=VCONSOLE, xorg=XORG_KEYBOARD):
    """[(layout, variant)] of the system keyboard; [] when unknown."""
    text = _read(vconsole)
    values = dict(re.findall(r"^\s*(XKBLAYOUT|XKBVARIANT)\s*=\s*(.*?)\s*$", text, re.M))
    found = layout_list(values.get("XKBLAYOUT"), values.get("XKBVARIANT"))
    if found:
        return found
    text = _read(xorg)
    options = dict(re.findall(r'^\s*Option\s+"(XkbLayout|XkbVariant)"\s+"([^"]*)"', text, re.M))
    return layout_list(options.get("XkbLayout"), options.get("XkbVariant"))


def system_layout(vconsole=VCONSOLE, xorg=XORG_KEYBOARD):
    """(layout, variant) of the system keyboard's first layout; ("", "") when unknown."""
    return next(iter(system_layouts(vconsole, xorg)), ("", ""))


def system_keyboard_arguments(layout, variant=""):
    """localectl's arguments for the keyboard chosen at install. A layout without the letters a-z gets a
    Latin one next to it, and the key that switches."""
    layouts = complete([(layout, variant)])
    options = switch_options("", layouts)
    names, kinds = (",".join(entry[part] for entry in layouts) for part in (0, 1))
    return ["localectl", "set-x11-keymap", names, "", kinds if kinds.strip(",") else ""] + ([options] if options else [])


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


def ini_input(text):
    """The xkb_ settings of a Wayfire config's [input]."""
    lines = text.split("\n")
    span = _input_span(lines)
    found = {}
    for line in lines[span[0]:span[1]] if span else []:
        match = re.match(r"^\s*xkb_(layout|variant|options)\s*=\s*(.*?)\s*$", line)
        if match:
            found[match.group(1)] = match.group(2)
    return found


def ini_layout(text):
    """(layout, variant) set in a Wayfire config's [input]; ("", "") when none."""
    found = ini_input(text)
    return found.get("layout", ""), found.get("variant", "")


def with_layouts(text, layouts, options=""):
    """TEXT with LAYOUTS in [input] (KeyboardLayout.js withXkbInput writes the same)."""
    lines = text.split("\n")
    names, kinds = (",".join(entry[part] for entry in layouts) for part in (0, 1))
    wanted = [f"xkb_layout = {names}"] + ([f"xkb_variant = {kinds}"] if kinds.strip(",") else []) + ([f"xkb_options = {options}"] if options else [])
    span = _input_span(lines)
    if span is None:
        while lines and not lines[-1].strip():
            lines.pop()
        return "\n".join(lines + ([""] if lines else []) + ["[input]"] + wanted + [""])
    start, end = span
    body = [line for line in lines[start:end] if not re.match(r"^\s*xkb_(layout|variant|options)\s*=", line)]
    return "\n".join(lines[:start] + wanted + body + lines[end:])


def with_layout(text, layout, variant=""):
    """TEXT with one layout in [input]."""
    return with_layouts(text, [(layout, variant)], ini_input(text).get("options", ""))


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
    """Write BASE with the system layouts to TARGET; False when BASE already has them (or they are unknown)."""
    layouts = latin_first(complete(system_layouts(vconsole, xorg)))
    if not layouts:
        return False
    text = pathlib.Path(base).read_text(encoding="utf-8")
    own = ini_input(text)
    if layout_list(own.get("layout"), own.get("variant")) == layouts:
        return False
    target = pathlib.Path(target)
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    _replace(target, with_layouts(text, layouts, switch_options(own.get("options"), layouts)))
    return True


def prepare_session_ini(ini, vconsole=VCONSOLE, xorg=XORG_KEYBOARD):
    """A person's wayfire.ini before their session starts; True when it changed. Without a layout it gets
    the system's. A layout in it is theirs and stays the first one; when none of theirs types a-z, a Latin
    one is added after them, so that the lock screen's password and every shortcut stay typeable."""
    ini = pathlib.Path(ini)
    if not ini.is_file():
        return False
    text = ini.read_text(encoding="utf-8")
    own = ini_input(text)
    if own.get("layout"):
        mine = layout_list(own["layout"], own.get("variant"))
        layouts = complete(mine)
        if len(mine) != len(own["layout"].split(",")) or layouts == mine:
            return False  # the person's own keyboard, or something written by hand
    else:
        layouts = complete(system_layouts(vconsole, xorg))
    if not layouts:
        return False
    _replace(ini, with_layouts(text, layouts, switch_options(own.get("options"), layouts)), like=ini)
    return True


def completed(layouts, variants, key=""):
    """What `--complete` prints."""
    listed = complete(layout_list(layouts, variants))
    about = [describe_layout(*entry) for entry in listed]
    return {"layouts": [{"layout": layout, "variant": variant, "known": info is None or info["known"], "latin": info is None or info["latin"]}
                        for (layout, variant), info in zip(listed, about)],
            "options": switch_options("", listed, key)}


def main(argv):
    try:
        if len(argv) == 3 and argv[0] == "--greeter-config":
            if write_greeter_config(argv[1], argv[2]):
                sys.stdout.write(f"{argv[2]}\n")
            return 0
        if len(argv) == 2 and argv[0] == "--session-ini":
            prepare_session_ini(argv[1])
            return 0
        if len(argv) in (3, 4) and argv[0] == "--complete":
            sys.stdout.write(json.dumps(completed(*argv[1:])) + "\n")
            return 0
    except Exception as error:  # noqa: BLE001 - the login screen and the session start whatever happens here
        sys.stderr.write(f"system keyboard not applied: {type(error).__name__}\n")
        return 0
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
