"""This computer's clock (Settings > Date & Time): set by hand while automatic time is off, and automatic time itself.

Spec: project/docs/architecture/specs/privilege-elevation-and-root-execution.md. An administrator with an
open approval; systemd-timedated does the change. Approvals end at a time of day, so a clock set back would
keep them open longer: every open approval is closed once the change was asked for, also when no good answer
came back (a call that timed out may still have set the clock). Turning automatic time on or off sets no time, so
the approvals stay open then.
"""
from __future__ import annotations

import json
import subprocess

import dbus

TIMEDATED = ("org.freedesktop.timedate1", "/org/freedesktop/timedate1", "org.freedesktop.timedate1")
FIRST_MS, LAST_MS = 1_577_836_800_000, 4_102_444_800_000  # 2020 to 2100, in UTC


def _error(message, name):
    return dbus.exceptions.DBusException(message, name=f"org.appmage.Root1.Error.{name}")


def _busctl(verb, *arguments):
    return subprocess.run(["busctl", "--system", verb, *TIMEDATED, *arguments],
                          capture_output=True, text=True, timeout=20, check=False)


class ClockOperations:
    def __init__(self, service, busctl=_busctl):
        self.service = service
        self.busctl = busctl

    def set(self, milliseconds, sender):
        moment = int(milliseconds)
        if not FIRST_MS <= moment < LAST_MS:
            raise _error("The date must be from 2020 to 2099.", "InvalidArgument")
        uid = self.service.sender_uid(sender)
        try:
            automatic = self.busctl("get-property", "NTP")
            if automatic.returncode == 0 and automatic.stdout.split() == ["b", "true"]:
                raise _error("Automatic time is on.", "AutomaticTime")
            try:
                done = self.busctl("call", "SetTime", "xbb", str(moment * 1000), "false", "false")
            finally:
                self.service.close_all_approvals()
        except (OSError, subprocess.SubprocessError):
            done = None
        if done is None or done.returncode != 0:
            self.service.log.event("error", "clock.set.failed", "The clock could not be set.", actorUid=uid)
            raise _error("The clock could not be set.", "OperationFailed")
        self.service.log.event("info", "clock.set", "The clock was set by hand.", actorUid=uid)
        return json.dumps({"ok": True}, separators=(",", ":"))

    def set_automatic(self, enabled, sender):
        uid = self.service.sender_uid(sender)
        wanted = "true" if enabled else "false"
        try:
            done = self.busctl("call", "SetNTP", "bb", wanted, "false")
        except (OSError, subprocess.SubprocessError):
            done = None
        if done is None or done.returncode != 0:
            self.service.log.event("error", "clock.automatic.failed", "Automatic time could not be changed.", actorUid=uid)
            raise _error("Automatic time could not be changed.", "OperationFailed")
        self.service.log.event("info", "clock.automatic", "Automatic time was changed.", actorUid=uid, enabled=wanted)
        return json.dumps({"ok": True}, separators=(",", ":"))
