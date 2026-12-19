"""Remember the display scale a person kept, for the sign-in screen.

Spec: project/docs/architecture/specs/sign-in-screen-scale.md. No password is asked, because it only
changes how big the sign-in screen looks. The request must come from the caller's session agent, and that
account must be using this computer's own screen now. Callers name connectors only; which screen is
connected there is read here, never taken from the caller.
"""
from __future__ import annotations

import json

import dbus

import appmage_sign_in_scale as sign_in_scale

ACTION = "org.appmage.display.sign-in-scale"
MAX_PAYLOAD = 2048
MAX_OUTPUTS = 8
LOGIND = "org.freedesktop.login1"


def _error(message, name):
    return dbus.exceptions.DBusException(message, name=f"org.appmage.Root1.Error.{name}")


def parse(payload):
    """{connector: scale} from {"screens": [{"output", "scale"}]}, or InvalidArgument."""
    raw = str(payload)
    try:
        request = json.loads(raw) if len(raw) <= MAX_PAYLOAD else None
        entries = request["screens"]
        if set(request) != {"screens"} or not isinstance(entries, list) or not 1 <= len(entries) <= MAX_OUTPUTS:
            raise ValueError
        scales = {}
        for entry in entries:
            if set(entry) != {"output", "scale"} or not isinstance(entry["output"], str):
                raise ValueError
            step = sign_in_scale.scale_step(entry["scale"])
            if step is None or not sign_in_scale.CONNECTOR.fullmatch(entry["output"]) or entry["output"] in scales:
                raise ValueError
            scales[entry["output"]] = step
        return scales
    except (ValueError, TypeError, KeyError, RecursionError):
        raise _error("The display scale request is not valid.", "InvalidArgument") from None


class SignInScaleOperations:
    def __init__(self, service, remember=sign_in_scale.remember):
        self.service = service
        self.remember = remember

    def _properties(self, path, interface):
        return dbus.Interface(
            self.service.bus.get_object(LOGIND, path), "org.freedesktop.DBus.Properties"
        ).GetAll(interface, timeout=5)

    def at_this_computer(self, uid):
        """Whether UID has an active desktop on this computer's own screen. Unknown counts as no."""
        try:
            manager = dbus.Interface(
                self.service.bus.get_object(LOGIND, "/org/freedesktop/login1"), f"{LOGIND}.Manager")
            for _id, session_uid, _name, seat, path in manager.ListSessions(timeout=5):
                if int(session_uid) != uid or not str(seat):
                    continue
                session = self._properties(path, f"{LOGIND}.Session")
                if (bool(session["Active"]) and not bool(session["Remote"])
                        and str(session["Class"]) == "user" and str(session["Type"]) == "wayland"):
                    return True
        except (dbus.exceptions.DBusException, KeyError, TypeError, ValueError):
            return False
        return False

    def set(self, payload, sender):
        self.service.authorize(sender, ACTION, session_agent=True)
        uid = self.service.sender_uid(sender)
        if not self.at_this_computer(uid):
            raise _error("Only someone using this computer's own screen can change this.", "NotAuthorized")
        scales = parse(payload)
        try:
            saved = self.remember(scales)
        except OSError:
            self.service.log.event("error", "sign_in_scale.save.failed",
                                   "Could not save the sign-in screen's display scale.", actorUid=uid)
            raise _error("The sign-in screen's display scale could not be saved.", "OperationFailed") from None
        if saved:
            self.service.log.event("info", "sign_in_scale.saved", "The sign-in screen's display scale was saved.",
                                   actorUid=uid, screens=len(saved))
        return json.dumps({"ok": True, "saved": saved}, separators=(",", ":"))
