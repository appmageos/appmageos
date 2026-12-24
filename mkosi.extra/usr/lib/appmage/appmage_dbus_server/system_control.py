"""Host-control operations exposed through the stable Root1 facade."""

import json
import os

import dbus
from appmage_process_identity import signal_verified, ProcessIdentityError


class SystemControlOperations:
    def __init__(self, service):
        self.service = service

    def kill_process_verified(self, pid, requested_signal, expected_key, sender):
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
