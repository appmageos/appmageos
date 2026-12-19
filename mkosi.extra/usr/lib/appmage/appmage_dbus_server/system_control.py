"""Host-control operations exposed through the stable Root1 facade."""

import json
import os
import subprocess

import dbus
from appmage_process_identity import signal_verified, ProcessIdentityError




class SystemControlOperations:
    def __init__(self, service):
        self.service = service

    def kill_process_verified(self, pid, requested_signal, expected_key, sender):
        self.service.authorize(sender, "org.appmage.system-monitor.control", session_agent=True)
        try:
            return json.dumps(signal_verified(pid, requested_signal, str(expected_key)))
        except (ProcessIdentityError, OSError, ValueError) as error:
            raise dbus.exceptions.DBusException(str(error), name="org.appmage.Root1.Error.OperationFailed")

    def kill_process(self, pid, signal, sender):
        pid, signal = int(pid), int(signal)
        if pid <= 1 or signal not in {1, 2, 9, 15, 18, 19}:
            raise dbus.exceptions.DBusException(
                "Unsupported process action.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        self.service.authorize(
            sender, "org.appmage.system-monitor.control", session_agent=True
        )
        try:
            os.kill(pid, signal)
        except ProcessLookupError:
            raise dbus.exceptions.DBusException(
                "Process no longer exists.",
                name="org.appmage.Root1.Error.OperationFailed",
            )
        except PermissionError:
            raise dbus.exceptions.DBusException(
                "Process action was denied.",
                name="org.appmage.Root1.Error.NotAuthorized",
            )
        return json.dumps({"success": True, "pid": pid, "signal": signal})


    def _sysupdate_pending(self):
        # Exit 0 means a newer version is already staged on
        # the inactive slot, waiting for a reboot to actually apply -- this
        # is systemd-sysupdate's own documented contract (systemd-sysupdate(8),
        # "pending" command), not something derived here.
        return subprocess.run(
            ["systemd-sysupdate", "pending"], capture_output=True, timeout=15, check=False
        ).returncode == 0

    def check_for_update(self, sender):
        # Self-service: checking for or downloading a system update is a normal desktop action, not one
        # that should need an admin password re-prompt every time (see the
        # org.appmage.system.update polkit action's own allow_any=yes).
        self.service.authorize(sender, "org.appmage.system.update")
        # "update" is exactly what systemd-sysupdate.timer already runs in
        # the background (systemd-sysupdate.service) -- this just lets a user
        # trigger the same check/download/stage on demand instead of waiting
        # for the timer. A real download can genuinely take a while on a
        # slow connection; matches Reset()'s own 1800s allowance for a
        # comparably long-running operation.
        # "No newer version available" is not a failure -- systemd-sysupdate
        # itself exits 0 in that case (man page: "If the version is already
        # installed or no newer version available, no operation is
        # executed"). run_command() already raises a typed
        # org.appmage.Root1.Error.OperationFailed on a genuine nonzero exit
        # (network, verification, disk space), so nothing extra to do here.
        self.service.run_command(["systemd-sysupdate", "update"], timeout=1800)
        return json.dumps({"ok": True, "pending": self._sysupdate_pending()})

    def update_status(self, sender):
        self.service.authorize(sender, "org.appmage.system.update")
        return json.dumps({"ok": True, "pending": self._sysupdate_pending()})

    def apply_pending_update(self, sender):
        self.service.authorize(sender, "org.appmage.system.update")
        if not self._sysupdate_pending():
            raise dbus.exceptions.DBusException(
                "No staged update is ready to apply.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        # Reboots the whole machine -- matches how a normal desktop's own
        # "Restart to apply update" action behaves; not gated behind
        # session_agent=True since any logged-in local user restarting
        # their own machine is not a privilege escalation, so it is self-service.
        self.service.run_command(["systemctl", "reboot"], timeout=30)
        return json.dumps({"ok": True})
