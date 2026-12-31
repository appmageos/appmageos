"""This computer always keeps an administrator who can sign in.

One rule, asked by every change that takes the administrator role away or removes an account
(users.py). The caller holds the account lock from this question until its change is done, so two
changes at the same time can't each count on the other one's administrator.
privilege-elevation-and-root-execution.md, "The last administrator".
"""
import pathlib
import pwd
import time

import dbus

from . import account_journal, account_storage, authorization, owner_identity

ROLE = "wheel"
SHADOW = pathlib.Path("/etc/shadow")
NO_LOGIN = ("nologin", "false")
LAST = "org.appmage.Root1.Error.LastAdministrator"
MESSAGE = "This computer needs at least one administrator who can sign in. Make another person an administrator first. Nothing was changed."
UNKNOWN = "This computer could not check whether another administrator can sign in. Nothing was changed. Try again in a moment."


def is_one(record):
    return ROLE in ((record or {}).get("memberOf") or [])


def _password(hashed):
    """Whether somebody can sign in with it: not empty, and not one of the marks that lock an account ("!", "*")."""
    return isinstance(hashed, str) and hashed.startswith("$")


def _shell(shell):
    return str(shell or "").rsplit("/", 1)[-1] not in NO_LOGIN


def can_sign_in(record, machine, now):
    """Whether homed lets the person of this record sign in on this computer now (NOW in seconds)."""
    state = ((record.get("status") or {}).get(machine) or {}).get("state")
    return (record.get("disposition", "regular") == "regular" and record.get("locked") is not True
            and state != "absent" and _shell(record.get("shell"))
            and (record.get("notBeforeUSec") or 0) <= now * 1_000_000 < (record.get("notAfterUSec") or float("inf"))
            and any(_password(value) for value in (record.get("privileged") or {}).get("hashedPassword") or []))


def classic_can_sign_in(now):
    """The people with an account in /etc/passwd who can sign in now (a homed one is in there too; see can_sign_in)."""
    shadow = {}
    for line in SHADOW.read_text().splitlines():
        fields = line.split(":")
        if len(fields) >= 8:
            shadow[fields[0]] = fields
    for user in pwd.getpwall():
        fields = shadow.get(user.pw_name)
        if (fields and user.pw_uid != 0 and _shell(user.pw_shell) and _password(fields[1])
                and not (fields[7].isdigit() and int(fields[7]) * 86400 <= now)):
            yield user


def _classic(known, now):
    """Administrators with an account in /etc/passwd instead of a homed one."""
    yield from (user.pw_name for user in classic_can_sign_in(now)
                if user.pw_name not in known and authorization.is_administrator(user.pw_uid))


def others(username, machine, now=None):
    """The administrators who can sign in, without USERNAME and without an account that is being made or removed."""
    now = time.time() if now is None else now
    known = owner_identity.homed_names()
    unsettled = {change["username"] for change in account_journal.pending(account_storage.VAR)}
    for name in sorted(set(known) - unsettled - {username}):
        record = owner_identity.homed_record(name)
        if record and is_one(record) and can_sign_in(record, machine, now):
            yield name
    yield from (name for name in _classic(known, now) if name != username and name not in unsettled)


def keep_one(username, record, machine):
    """Refuse a change that takes USERNAME away as an administrator when nobody else is left. An answer
    that is missing is not a yes."""
    if not is_one(record):
        return
    try:
        if next(others(username, machine), None) is not None:
            return
    except (owner_identity.IdentityUnavailable, OSError):
        raise dbus.exceptions.DBusException(UNKNOWN, name="org.appmage.Root1.Error.OperationFailed") from None
    raise dbus.exceptions.DBusException(MESSAGE, name=LAST)
