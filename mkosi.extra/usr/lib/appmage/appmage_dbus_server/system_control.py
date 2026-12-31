"""Host-control operations exposed through the stable Root1 facade."""

import json

import dbus
from appmage_process_identity import signal_held, signal_verified, ProcessIdentityError

from . import needed_processes


def _allow(pid, signal):
    if signal != needed_processes.CONTINUE and needed_processes.is_needed(pid):
        raise dbus.exceptions.DBusException(needed_processes.MESSAGE, name=needed_processes.ERROR)


class SystemControlOperations:
    def __init__(self, service):
        self.service = service

    def kill_process_verified(self, pid, requested_signal, expected_key, sender):
        try:
            return json.dumps(signal_verified(pid, requested_signal, str(expected_key), _allow))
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
            signal_held(pid, signal, allow=_allow)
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
        except (ProcessIdentityError, OSError) as error:
            raise dbus.exceptions.DBusException(str(error), name="org.appmage.Root1.Error.OperationFailed")
        return json.dumps({"success": True, "pid": pid, "signal": signal})
