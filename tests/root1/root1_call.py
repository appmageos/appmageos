"""Call a Root1 method the way the bus does: the real authorization table first, then the method.

``Root`` is the real ``RootAuthorization``; only the outside world is a stand-in: who the caller is,
whether that account is an administrator, whether an approval is open, and polkit's answer."""
from __future__ import annotations

import pathlib
import sys
import time

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import authorization  # noqa: E402
from real_dbus import StandIn  # noqa: E402

ACCOUNT = "00000000-0000-4000-8000-000000001000"


class Root(authorization.RootAuthorization):
    def __init__(self, *, agent=True, admin=True, window=False, approval=None, uid=1000, polkit=True):
        self.agent, self.admin, self.uid, self.polkit = agent, admin, uid, polkit
        self.asked = []  # what polkit was asked: (action, with the session agent's detail)
        self.bus = None
        self.authority = StandIn("org.freedesktop.PolicyKit1.Authority", CheckAuthorization=self._polkit_answers)
        self.start_authorization()
        soon, ends = time.time() * 1000 + 60_000, authorization.since_start_ms() + 60_000
        if window:
            self._session_elevation[uid] = {scope: (soon, ACCOUNT, ends) for scope in authorization.SCOPES}
        if approval:
            self._one_time_grants[(uid, approval)] = (soon, ACCOUNT, ends)

    def sender_uid(self, _sender):
        return self.uid

    def session_agent_identity_error(self, _sender):
        return None if self.agent else "unexpected process identity"

    def is_administrator(self, uid):
        return uid == 0 or self.admin

    def _open(self, entry, _uid):
        return bool(entry) and entry[0] > time.time() * 1000

    def _polkit_answers(self, _subject, action, details, _flags, _cancellation):
        self.asked.append((action, "appmage.session-agent" in details))
        return (self.polkit, False, {})

    def call(self, name, operation, *arguments, sender=":1.5"):
        self.authorize_method(name, sender, arguments)
        return operation(*arguments, sender)


def administrator(**more):
    """An administrator's desktop with an open approval."""
    return Root(window=True, **more)


# Every way an administrator's method must refuse, whatever the caller says about itself.
def refused_callers():
    return {
        "a standard account, even with an open window": Root(admin=False, window=True),
        "an administrator who has not approved": Root(window=False),
        "a program that is not the session agent": Root(agent=False, window=True),
        "polkit says no": Root(window=True, polkit=False),
    }


def denied(*bound):
    """The exception classes a refusal can have: the table and the test may have bound different
    dbus modules (dbus_isolation.py)."""
    return (authorization.dbus.exceptions.DBusException, *(module.exceptions.DBusException for module in bound))
