"""System mode (live vs installed) -- the one generic signal apps and
system units use to gate features that make no sense on the live medium
(auto-update, some provisioning, etc.).

`installed.json` under /var is the single source of truth (written once by
the installer via appmage-mark-installed). This module only reads it; the
transition fires org.appmage.Root1 SystemModeChanged so the session layer
can react without polling.
"""

import json
import pathlib

INSTALLED_MARKER = pathlib.Path("/var/lib/appmage/provisioning/installed.json")
DEV_MODE_MARKER = pathlib.Path("/usr/lib/appmage/development-mode")


def current_mode():
    return "installed" if INSTALLED_MARKER.exists() else "live"


def installed_at():
    try:
        data = json.loads(INSTALLED_MARKER.read_text(encoding="utf-8"))
        return data.get("installedAt") or data.get("timestamp")
    except (OSError, ValueError):
        return None


class SystemModeOperations:
    def __init__(self, service):
        self.service = service
        self._last = current_mode()

    def get_mode(self, sender):
        # Read-only, no authorization -- every app needs this to render
        # correctly and it leaks nothing.
        return json.dumps({
            "ok": True,
            "mode": current_mode(),
            "installedAt": installed_at(),
            "developmentMode": DEV_MODE_MARKER.exists(),
        })

    def poll_transition(self):
        """Called from a GLib timeout in the daemon -- emit the signal once
        the live->installed transition is observed. Cheap (one stat)."""
        now = current_mode()
        if now != self._last:
            self._last = now
            self.service.SystemModeChanged(json.dumps({
                "mode": now, "installedAt": installed_at(),
            }))
        return True
