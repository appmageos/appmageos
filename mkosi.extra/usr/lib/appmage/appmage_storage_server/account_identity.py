"""Which local account a UID belongs to right now, checked with systemd-homed.

Internal only. The identity is the account's UUID, so a UID reused by a new
account never inherits the previous account's app grants or backup policy.
"""
from dataclasses import dataclass
import json
import re
import pwd
from uuid import UUID

import dbus

from .sync import active_home, home_manager


@dataclass(frozen=True)
class Account:
    uid: int
    gid: int
    name: str
    identity: UUID


def active_account(uid, bus=None):
    """Bind one active local account. Device content needs no access to its home."""
    return _account(uid, bus, require_active=True)


def registered_account(uid, bus=None):
    """Validate a backup policy binding even when the home is offline."""
    return _account(uid, bus, require_active=False)


def _account(uid, bus, *, require_active):
    if type(uid) is not int or not 1000 <= uid < 65534:
        return None
    try:
        user = active_home(uid, bus, allow_online_resize=True) if require_active else pwd.getpwuid(uid)
        if user is None or not re.fullmatch("[a-z_][a-z0-9_-]{0,30}", user.pw_name):
            return None
        home = "/home/" + user.pw_name
        manager = home_manager(bus)
        if user.pw_dir != home:
            # NSS can return "/" while a homed home is deactivated. It
            # is never a data path or sufficient to establish ownership.
            if require_active or user.pw_dir != "/" or user.pw_uid != uid:
                return None
            status = manager.GetHomeByUID(dbus.UInt32(uid), timeout=5)
            if (str(status[0]) != user.pw_name or str(status[1]) != "inactive"
                    or int(status[2]) != user.pw_gid or str(status[4]) != home):
                return None
        raw, _, _ = manager.GetUserRecordByUID(dbus.UInt32(uid), timeout=5)
        # Never log, return or persist the full record.
        record = json.loads(raw)
        storage = record.get("storage")
        # A subvolume home (every home since 0.3) or a 0.2 directory home.
        if storage not in ("directory", "subvolume"):
            return None
        suffix = ".homedir"
        if (record.get("disposition") != "regular"
                or record.get("userName") != user.pw_name or record.get("realm")
                or record.get("imagePath") != home + suffix
                or record.get("uid", uid) != uid or record.get("locked", False)):
            return None
        identity = UUID(record["uuid"])
        if identity.int:
            return Account(uid, user.pw_gid, user.pw_name, identity)
    except (IndexError, KeyError, ValueError, TypeError, AttributeError, OSError, dbus.exceptions.DBusException):
        pass
    return None
