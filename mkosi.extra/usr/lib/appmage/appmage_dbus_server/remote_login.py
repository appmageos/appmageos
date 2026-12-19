"""Remote login (the OpenSSH server) on/off.

Release images ship with sshd disabled and development images enable it by
preset (see 20-appmage-hardware.preset / 90-appmage-dev.preset). This is the
one typed switch an administrator uses to change that on a machine: callers
pass a boolean, never a unit name, command or path, and only ``sshd.service``
is ever touched.
"""
from __future__ import annotations

import json
import subprocess

import dbus


UNIT = "sshd.service"
SYSTEMCTL = "/usr/bin/systemctl"


def _systemctl(*args, timeout=60):
    return subprocess.run(
        [SYSTEMCTL, *args, UNIT],
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )


def read_state():
    enabled = _systemctl("is-enabled", timeout=15).stdout.strip()
    active = _systemctl("is-active", timeout=15).stdout.strip()
    return {
        "ok": True,
        # "not-found": the image has no OpenSSH server at all.
        "available": enabled != "" and enabled != "not-found",
        "enabled": enabled == "enabled",
        "active": active == "active",
    }


class RemoteLoginOperations:
    def __init__(self, service):
        self.service = service

    def get(self, _sender):
        return json.dumps(read_state(), separators=(",", ":"))

    def set(self, enabled, sender):
        self.service.authorize(sender, "org.appmage.remote-login.manage", session_agent=True)
        enabled = bool(enabled)
        result = _systemctl("enable" if enabled else "disable", "--now")
        if result.returncode != 0:
            message = (result.stderr or result.stdout or "systemctl failed").strip()[:400]
            self.service.log.event(
                "error", "remote_login.change.failed",
                f"Could not turn remote login {'on' if enabled else 'off'}: {message}",
                actorUid=self.service.sender_uid(sender),
            )
            raise dbus.exceptions.DBusException(
                f"Could not turn remote login {'on' if enabled else 'off'}: {message}",
                name="org.appmage.Root1.Error.Failed",
            )
        state = read_state()
        self.service.log.event(
            "info", "remote_login.changed",
            f"Remote login turned {'on' if enabled else 'off'}.",
            actorUid=self.service.sender_uid(sender), enabled=state["enabled"], active=state["active"],
        )
        return json.dumps(state, separators=(",", ":"))
