#!/usr/bin/env python3
"""The display scale of the sign-in screen, per screen.

Spec: project/docs/architecture/specs/sign-in-screen-scale.md

Two users of one format:
- Root1 (appmage_dbus_server/sign_in_scale.py) calls remember() when a person keeps a scale in
  Settings > Display.
- start-login-shell runs this file as the greeter before the compositor starts. It prints the path of a
  Wayfire configuration with the remembered scales, or nothing: then the sign-in screen starts with its
  normal configuration. Every problem (no file, a broken file, an unknown screen, a screen too small
  for any larger step) means "nothing", never an error.

A screen is named by a hash of its EDID identity (maker, product, serial number), so the file holds no
serial number. A screen without an EDID is named by its connector.
"""
from __future__ import annotations

import hashlib
import json
import os
import pathlib
import re
import sys
import tempfile
import time

STATE = pathlib.Path("/var/lib/appmage/config/sign-in-scale.json")
DRM = pathlib.Path("/sys/class/drm")
BASE_CONFIG = pathlib.Path("/etc/greetd/wayfire-login.ini")

# The steps Settings > Display offers (DisplayPanel.js, #mon-scale); a test keeps them equal.
STEPS = (1.0, 1.25, 1.5, 1.75, 2.0)
MAX_SCREENS = 16
MAX_FILE_BYTES = 16 * 1024
# The sign-in page with its longest error line and the recovery-key link needs 505 px of height in its
# short-screen layout (Tamil, the longest of the five languages; English needs 469). Measured 2026-12-22 in
# WebKit by desktop-shell/tests/browser/sign-in-height/run.sh, which fails when this number is too small.
MIN_LOGICAL_WIDTH = 800
MIN_LOGICAL_HEIGHT = 505
# At a cold boot the graphics driver may still be finding its screens.
SCREEN_WAIT_S = 1.5
# The recommended scale for a screen nobody chose one for (so people see a
# proper screen instead of a tiny one). Pixels per inch / 105, rounded down
# unless within 0.08 of the next step: 15.6" 1080p 125 %, 14" 1080p 150 %, 13.3" 2560x1600 200 %,
# 24" 1080p and 27" 1440p 100 %, 27" 4K 150 %. It must leave the desktop 1280 x 720.
RECOMMEND_DPI = 105.0
RECOMMEND_ROUND_UP = 0.08
MIN_DESKTOP_WIDTH = 1280
MIN_DESKTOP_HEIGHT = 720
# What the EDID says the picture measures must be believable: a projector or many TVs say 0, some
# monitors write the aspect ratio (16 x 9 cm) as the size, so under 20 cm across counts as unknown.
# Beyond 1 m across (about 40 inches) it is a TV, watched from a distance: 100 %.
PLAUSIBLE_MM = ((200, 1000), (110, 700))
MAX_SHAPE_ERROR = 0.12

# A kernel connector name: "eDP-1", "HDMI-A-1", "Virtual-1". No dot or slash can get through.
CONNECTOR = re.compile(r"[A-Za-z]{1,12}(?:-[A-Za-z]{1,2})?-[0-9]{1,3}", re.ASCII)
SCREEN_ID = re.compile(r"edid-[0-9a-f]{32}|port-" + CONNECTOR.pattern, re.ASCII)
EDID_HEADER = b"\x00\xff\xff\xff\xff\xff\xff\x00"


def scale_step(value):
    """The offered step VALUE is, or None."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return next((step for step in STEPS if abs(step - value) < 0.005), None)


def _connector_dir(connector, drm):
    """The sysfs folder of a connected screen, or None."""
    if not CONNECTOR.fullmatch(connector):
        return None
    for path in sorted(drm.glob(f"card[0-9]*-{connector}")):
        if not re.fullmatch(r"card[0-9]+-" + re.escape(connector), path.name):
            continue
        try:
            if (path / "status").read_text(encoding="ascii").strip() == "connected":
                return path
        except (OSError, ValueError):
            continue
    return None


def _edid_id(edid):
    """A hash of who made this screen and which one it is, or None without a usable EDID."""
    if len(edid) < 128 or edid[:8] != EDID_HEADER:
        return None
    identity = edid[8:18]  # maker, product, serial number, week and year
    for start in (54, 72, 90, 108):
        block = edid[start:start + 18]
        if block[:3] == b"\x00\x00\x00" and block[3] == 0xFF:  # the serial number as text
            identity += block[5:18]
    return "edid-" + hashlib.sha256(identity).hexdigest()[:32]


def screen_id(connector, drm=DRM):
    """The name a connected screen has in the file, or None when nothing is connected there."""
    path = _connector_dir(connector, drm)
    if path is None:
        return None
    try:
        edid = (path / "edid").read_bytes()
    except OSError:
        edid = b""
    return _edid_id(edid) or f"port-{connector}"


def connected(drm=DRM):
    """Connector names of the screens connected now."""
    names = set()
    for path in drm.glob("card[0-9]*-*"):
        name = path.name.split("-", 1)[1]
        if _connector_dir(name, drm) is not None:
            names.add(name)
    return sorted(names)


def start_size(connector, drm=DRM):
    """(width, height) the compositor starts this screen with, or None. The kernel lists the preferred mode first."""
    path = _connector_dir(connector, drm)
    try:
        first = (path / "modes").read_text(encoding="ascii").splitlines()[0]
    except (AttributeError, IndexError, OSError, ValueError):
        return None
    match = re.match(r"([0-9]{2,5})x([0-9]{2,5})", first)
    return (int(match[1]), int(match[2])) if match else None


def physical_mm(edid):
    """(width, height) of the picture in mm from the EDID, or None. The first detailed timing gives mm;
    the basic block gives whole cm and is the fallback."""
    if len(edid) < 128 or edid[:8] != EDID_HEADER:
        return None
    timing = edid[54:72]
    if timing[0] or timing[1]:  # a detailed timing, not a text descriptor
        width = timing[12] | (timing[14] >> 4) << 8
        height = timing[13] | (timing[14] & 0x0F) << 8
        if width and height:
            return (width, height)
    if edid[21] and edid[22]:
        return (edid[21] * 10, edid[22] * 10)
    return None


def recommended(connector, drm=DRM):
    """The scale a screen should start at when nobody chose one: 1.0 unless its size is known and believable."""
    if connector.startswith(("Virtual", "VIRTUAL", "Unknown", "Writeback")):
        return 1.0
    path = _connector_dir(connector, drm)
    size = start_size(connector, drm)
    if path is None or size is None:
        return 1.0
    try:
        mm = physical_mm((path / "edid").read_bytes())
    except OSError:
        mm = None
    if mm is None:
        return 1.0
    (low_w, high_w), (low_h, high_h) = PLAUSIBLE_MM
    if not (low_w <= mm[0] <= high_w and low_h <= mm[1] <= high_h):
        return 1.0
    # The picture's shape must match the mode's, or the size is not this mode's (rotated, made up).
    if abs((mm[0] / mm[1]) / (size[0] / size[1]) - 1) > MAX_SHAPE_ERROR:
        return 1.0
    wanted = (size[0] / (mm[0] / 25.4)) / RECOMMEND_DPI + RECOMMEND_ROUND_UP
    fits = [step for step in STEPS if step <= wanted
            and size[0] / step >= MIN_DESKTOP_WIDTH and size[1] / step >= MIN_DESKTOP_HEIGHT]
    return max(fits, default=1.0)


def recommendations(drm=DRM):
    """{connector: recommended scale} for every screen connected now."""
    return {name: recommended(name, drm) for name in connected(drm)}


def usable(size, scale):
    """Whether the sign-in page still fits at SCALE."""
    return size is not None and size[0] / scale >= MIN_LOGICAL_WIDTH and size[1] / scale >= MIN_LOGICAL_HEIGHT


def fitting_step(size, kept):
    """The largest offered step up to KEPT at which the sign-in page fits; 1.0 when no larger one does."""
    return max((step for step in STEPS if step <= kept and usable(size, step)), default=1.0)


def load(state=STATE):
    """{screen id: scale}, oldest first. Anything that is not exactly right is left out; never raises."""
    try:
        with open(state, "rb") as source:
            raw = source.read(MAX_FILE_BYTES + 1)
        record = json.loads(raw) if len(raw) <= MAX_FILE_BYTES else None
        entries = record["screens"] if record["schemaVersion"] == 1 else []
        screens = {}
        for entry in entries if isinstance(entries, list) else []:
            if not isinstance(entry, dict) or not isinstance(entry.get("id"), str):
                continue
            step = scale_step(entry.get("scale"))
            if step is not None and SCREEN_ID.fullmatch(entry["id"]):
                screens[entry["id"]] = step
        return dict(list(screens.items())[-MAX_SCREENS:])
    except (OSError, ValueError, TypeError, KeyError, RecursionError):
        return {}


def remember(scales, state=STATE, drm=DRM):
    """Save {connector: scale} for the connected screens. Returns the connectors that were saved.

    The last one kept for a screen wins; the screens kept longest ago make room for new ones."""
    screens, saved = load(state), []
    for connector, scale in scales.items():
        name, step = screen_id(connector, drm), scale_step(scale)
        if name is None or step is None:
            continue
        screens.pop(name, None)
        screens[name] = step
        saved.append(connector)
    if not saved:
        return saved
    record = {"schemaVersion": 1,
              "screens": [{"id": name, "scale": step} for name, step in list(screens.items())[-MAX_SCREENS:]]}
    import appmage_modes  # Root1's half only: the greeter runs this file with -I, which finds no neighbours
    appmage_modes.folder(state.parent, 0o755)  # the greeter passes through
    descriptor, temporary = tempfile.mkstemp(prefix=".sign-in-scale.", dir=state.parent)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as output:
            json.dump(record, output, separators=(",", ":"))
            output.write("\n")
            output.flush()
            os.fchmod(output.fileno(), 0o644)  # the greeter reads it
            os.fsync(output.fileno())
        os.replace(temporary, state)
    finally:
        pathlib.Path(temporary).unlink(missing_ok=True)
    return saved


def greeter_scales(state=STATE, drm=DRM, wait=SCREEN_WAIT_S):
    """{connector: scale} for the sign-in screen: known screens with the kept scale, or the largest step below
    it that fits. Screens that stay at 100 % are left out."""
    screens = load(state)
    # Wait for the graphics driver only when a scale was kept, as before: otherwise one look.
    deadline = time.monotonic() + (wait if screens else 0)
    while not (names := connected(drm)) and time.monotonic() < deadline:
        time.sleep(0.05)
    scales = {}
    for name in names:
        kept = screens.get(screen_id(name, drm))
        # A screen nobody kept a scale for starts at its recommended one.
        step = fitting_step(start_size(name, drm), kept if kept is not None else recommended(name, drm))
        if step != 1.0:
            scales[name] = step
    return scales


def write_greeter_config(target, state=STATE, drm=DRM, base=BASE_CONFIG, wait=SCREEN_WAIT_S):
    """Write BASE plus the remembered scales to TARGET; False when there is nothing to add.

    Only `scale` is written. Without `mode` the compositor picks the screen's own mode; `mode = auto`
    made it spin."""
    scales = greeter_scales(state, drm, wait)
    if not scales:
        return False
    sections = "".join(f"\n[output:{name}]\nscale = {step:.6f}\n" for name, step in scales.items())
    text = base.read_text(encoding="utf-8").rstrip("\n") + "\n" + sections
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    temporary = target.with_name(f".{target.name}.{os.getpid()}")
    temporary.write_text(text, encoding="utf-8")
    os.replace(temporary, target)
    return True


def main(argv):
    if argv == ["--recommend"]:
        # For the desktop session (Display.js): {connector: scale}; {} when anything goes wrong.
        try:
            sys.stdout.write(json.dumps(recommendations(DRM)) + "\n")
        except Exception as error:  # noqa: BLE001 - a recommendation never stops anything
            sys.stderr.write(f"recommended scale not read: {type(error).__name__}\n")
            sys.stdout.write("{}\n")
        return 0
    # --base: the configuration to add the scales to (start-login-shell passes the one with the
    # system keyboard, appmage_keyboard.py); the shipped one by default.
    base = BASE_CONFIG
    if len(argv) == 4 and argv[2] == "--base":
        base, argv = pathlib.Path(argv[3]), argv[:2]
    if len(argv) != 2 or argv[0] != "--greeter-config":
        return 2
    try:
        if write_greeter_config(pathlib.Path(argv[1]), base=base):
            sys.stdout.write(f"{argv[1]}\n")
    except Exception as error:  # noqa: BLE001 - the sign-in screen must start whatever happens here
        sys.stderr.write(f"sign-in scale not applied: {type(error).__name__}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
