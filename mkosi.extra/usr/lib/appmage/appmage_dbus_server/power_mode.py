"""Choose this computer's power mode: performance, balanced or power saver (Settings > Power, quick settings,
saving power at low battery).

Spec: project/docs/architecture/specs/privilege-elevation-and-root-execution.md. power-profiles-daemon lets whoever
sits at the computer do this, but the session server belongs to no login session, so it is refused there. No password
is asked. The request must come from the caller's session agent, and that account must be using this computer's own
screen now.
"""
from __future__ import annotations

import json
import subprocess

import dbus

from .lanes import on_main

PROFILES = ("org.freedesktop.UPower.PowerProfiles", "/org/freedesktop/UPower/PowerProfiles",
            "org.freedesktop.UPower.PowerProfiles")
MODES = ("performance", "balanced", "power-saver")


def _error(message, name):
    return dbus.exceptions.DBusException(message, name=f"org.appmage.Root1.Error.{name}")


def _busctl(verb, *arguments):
    return subprocess.run(["busctl", "--system", verb, *PROFILES, *arguments],
                          capture_output=True, text=True, timeout=20, check=False)


class PowerModeOperations:
    def __init__(self, service, busctl=_busctl):
        self.service = service
        self.busctl = busctl

    def set(self, mode, sender):
        uid = self.service.sender_uid(sender)
        if not on_main(lambda: self.service.sign_in_scale.at_this_computer(uid)):
            raise _error("Only someone using this computer's own screen can change this.", "NotAuthorized")
        mode = str(mode)
        if mode not in MODES:
            raise _error("The power mode is not valid.", "InvalidArgument")
        try:
            done = self.busctl("set-property", "ActiveProfile", "s", mode)
        except (OSError, subprocess.SubprocessError):
            done = None
        if done is None or done.returncode != 0:
            self.service.log.event("error", "power_mode.set.failed", "The power mode could not be changed.", actorUid=uid)
            raise _error("The power mode could not be changed.", "OperationFailed")
        self.service.log.event("info", "power_mode.set", "The power mode was changed.", actorUid=uid, mode=mode)
        return json.dumps({"ok": True}, separators=(",", ":"))
