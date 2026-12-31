"""polkit, as Root1 and the installer ask it: found by its name, and only a clear yes is a yes."""
from __future__ import annotations

import logging

import dbus

LOG = logging.getLogger("appmage-dbus-server.polkit")


def authority(bus):
    """For as long as the service runs: asked by its name, so a restarted polkit is asked as well."""
    return dbus.Interface(bus.get_object("org.freedesktop.PolicyKit1", "/org/freedesktop/PolicyKit1/Authority",
                                         follow_name_owner_changes=True), "org.freedesktop.PolicyKit1.Authority")


def is_yes(result, action):
    """polkit answers with one value, (authorized, challenge, details). Any other answer is a no."""
    if not (isinstance(result, tuple) and len(result) == 3 and isinstance(result[0], (bool, dbus.Boolean))):
        LOG.error("polkit's answer about %s can't be read: %s", action, type(result).__name__)
        return False
    return bool(result[0])
