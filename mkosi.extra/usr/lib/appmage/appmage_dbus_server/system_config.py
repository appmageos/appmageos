"""AppMage-owned machine configuration that has no upstream D-Bus API."""

import json
import logging
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import time
import types

import appmage_modes
import dbus

from . import administrators, owner_identity

LOG = logging.getLogger("appmage-dbus-server.system-config")

AUTOLOGIN_STATE = pathlib.Path("/var/lib/appmage/config/autologin.json")

# The OS build bakes a per-profile default here (build-os.sh writes
# APPMAGE_PORTAL_URL=<dev|release default>) -- this file is NOT touched at
# runtime by anything. It is the bottom of the priority chain, never the
# top: a real distributed image, freshly installed, has no override file
# and therefore always resolves to this baked value (release ->
# https://os.appmage.online; nothing else).
BUILT_IN_ENDPOINTS_ENV = pathlib.Path("/etc/appmage/endpoints.env")
BUILT_IN_DEFAULT_PORTAL_URL = "https://os.appmage.online"

# System-wide, admin-set override. This is the ONLY place a running
# AppMageOS ever changes which portal it talks to -- both the OS-update
# engine (system_update.py, no user session, may run before any login)
# and the session layer (OSSupernet.getPortalUrl(), for enrollment /
# subsystem / app-catalog access) resolve through resolve_portal_url()
# below. There is deliberately no per-user variant: which portal a
# machine gets updates/subsystems from is a machine-level fact, not a
# per-desktop-account preference (the Settings UI already requires admin
# elevation to change it, which only made sense if this was always meant
# to be machine-wide).
PORTAL_URL_OVERRIDE = pathlib.Path("/var/lib/appmage/config/portal-url-override.json")

# Same shape build-os.sh already enforces for a baked default: a real
# https:// URL for any legitimate self-hosted/production deployment, or
# one of the specific local/dev-loopback forms this project's own test
# and dev tooling uses. Anything else is rejected outright rather than
# silently accepted.
_PORTAL_URL_RE = re.compile(
    r"^https://[^\s]+$"
    r"|^http://(localhost|127\.0\.0\.1|10\.0\.2\.2|os-dev\.appmage\.online)(:[0-9]+)?$"
)


def _read_baked_default():
    try:
        for line in BUILT_IN_ENDPOINTS_ENV.read_text(encoding="utf-8").splitlines():
            if line.startswith("APPMAGE_PORTAL_URL="):
                return line.split("=", 1)[1].strip()
    except OSError:
        pass
    return BUILT_IN_DEFAULT_PORTAL_URL


def resolve_portal_url():
    """The single source of truth for "which portal does this machine
    talk to" -- admin-set override, else the profile's baked default,
    else the hardcoded production URL. Every caller in this daemon
    (system_update.py included) must go through this, never read
    PORTAL_URL_OVERRIDE or endpoints.env directly."""
    try:
        data = json.loads(PORTAL_URL_OVERRIDE.read_text(encoding="utf-8"))
        url = str(data.get("url") or "").strip()
        if url:
            return url
    except (OSError, ValueError):
        pass
    return _read_baked_default()


def _open_folder(folder):
    """The folder of these files. Other accounts pass through it: the sign-in screen reads its display scale there,
    every session the policy of this computer. Each file has its own mode."""
    appmage_modes.folder(folder, 0o755)


def _write_autologin(record):
    _open_folder(AUTOLOGIN_STATE.parent)
    fd, temporary = tempfile.mkstemp(
        prefix=".autologin.", dir=AUTOLOGIN_STATE.parent
    )
    try:
        with os.fdopen(fd, "w") as output:
            output.write(json.dumps(record) + "\n")
            output.flush()
            os.fsync(output.fileno())
        os.chmod(temporary, 0o600)
        os.replace(temporary, AUTOLOGIN_STATE)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def set_autologin(record, run):
    """Save the choice and apply it to the login screen. The next boot applies it again."""
    _write_autologin(record)
    try:
        run(["/usr/lib/appmage/appmage-etc-sync"], timeout=60)
    except Exception:  # noqa: BLE001 - the saved choice is what counts
        LOG.exception("The login screen takes the autologin change at the next boot")


def autologin_of(username):
    """The automatic login setting, if it is on for this account."""
    try:
        record = json.loads(AUTOLOGIN_STATE.read_text())
    except (OSError, ValueError):
        return None
    on = isinstance(record, dict) and record.get("enabled") and record.get("username") == username
    return record if on else None


def drop_autologin(username, run):
    """Turn automatic login off if it names this account. Returns the record to restore, or None."""
    record = autologin_of(username)
    if record is None:
        return None
    set_autologin({"schemaVersion": 1, "enabled": False}, run)
    return record


def allow_autologin(username):
    """Refuse automatic login for an account that could not be signed in at startup; the computer would start without
    a desktop for it. homed opens a home folder only with the person's password, whatever its storage, and nobody types
    one then (systemd's pam_systemd_home and homework.c)."""
    try:
        homed = owner_identity.homed_record(username) is not None
        allowed = homed or any(user.pw_name == username for user in administrators.classic_can_sign_in(time.time()))
    except (owner_identity.IdentityUnavailable, OSError):
        raise dbus.exceptions.DBusException(
            "This computer could not check that account. Automatic login was not changed. Try again in a moment.",
            name="org.appmage.Root1.Error.OperationFailed") from None
    if homed:
        raise dbus.exceptions.DBusException(
            "This account's home folder opens only with its password, so it can't log in automatically.",
            name="org.appmage.Root1.Error.AutologinNeedsPassword")
    if not allowed:
        raise dbus.exceptions.DBusException(
            "There is no account of that name that is allowed to sign in, so it can't log in automatically.",
            name="org.appmage.Root1.Error.AutologinNotAllowed")


def cli_autologin(raw_config):
    """`os-cfg autologin enable|disable` (root only, the configuration on stdin): the same change with the same rules."""
    def run(args, timeout):
        subprocess.run(args, timeout=timeout, check=True)
    try:
        SystemConfigurationOperations(types.SimpleNamespace(run_command=run)).configure_autologin(raw_config, None)
        return 0
    except dbus.exceptions.DBusException as error:
        sys.stderr.write(f"{error.get_dbus_message()}\n")
        return 1


class SystemConfigurationOperations:
    def __init__(self, service):
        self.service = service

    def configure_autologin(self, raw_config, sender):
        try:
            config = json.loads(str(raw_config))
        except Exception:
            raise dbus.exceptions.DBusException(
                "Autologin configuration must be JSON.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        if not isinstance(config, dict):
            raise dbus.exceptions.DBusException(
                "Autologin configuration must be an object.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        enabled = bool(config.get("enabled"))
        record = {"schemaVersion": 1, "enabled": enabled}
        if enabled:
            username = str(config.get("username") or "")
            allow_autologin(username)
            record["username"] = username
        _write_autologin(record)
        self.service.run_command(["/usr/lib/appmage/appmage-etc-sync"], timeout=60)
        return json.dumps({"success": True, **record})

    def get_portal_url(self, sender):
        # Read-only, no authorization -- every component (session layer
        # included) needs this to render/operate correctly and it leaks
        # nothing sensitive.
        overridden = PORTAL_URL_OVERRIDE.exists()
        return json.dumps({
            "ok": True,
            "url": resolve_portal_url(),
            "isOverride": overridden,
            "builtInUrl": _read_baked_default(),
        })

    def set_portal_url(self, url, sender):
        # Machine-wide and admin-gated: which portal this machine talks
        # to affects OS updates, subsystem installs, and app-catalog
        # access for every user on it.
        url = str(url or "").strip()
        if not url:
            # Clear the override -- revert to this profile's baked default.
            PORTAL_URL_OVERRIDE.unlink(missing_ok=True)
            return json.dumps({"ok": True, "url": resolve_portal_url(), "isOverride": False})
        if not _PORTAL_URL_RE.match(url):
            raise dbus.exceptions.DBusException(
                f"Unsupported or invalid portal URL: {url}",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        _open_folder(PORTAL_URL_OVERRIDE.parent)
        fd, temporary = tempfile.mkstemp(prefix=".portal-url.", dir=PORTAL_URL_OVERRIDE.parent)
        try:
            with os.fdopen(fd, "w") as output:
                output.write(json.dumps({"schemaVersion": 1, "url": url}) + "\n")
                output.flush()
                os.fsync(output.fileno())
            os.chmod(temporary, 0o600)
            os.replace(temporary, PORTAL_URL_OVERRIDE)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
        return json.dumps({"ok": True, "url": url, "isOverride": True})
