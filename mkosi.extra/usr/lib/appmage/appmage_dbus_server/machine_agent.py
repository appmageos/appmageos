"""Durable machine-agent enrollment owned by Root1."""

import json
import os
import pathlib
import pwd
import logging
import subprocess
import tempfile

import dbus
import appmage_modes
import appmage_user_dirs

from .people_sessions import lock_screens, people_sessions

LOG = logging.getLogger("appmage-dbus-server.machine-agent")

STATE = pathlib.Path("/var/lib/appmage/machine-agent")
# Joining this computer to an AppMage Account, releasing it, its joining key and who may
# remote-login to it are machine-level: an administrator of this computer decides them
# (like realmd's org.freedesktop.realmd.configure-realm). Personal sign-in is not gated.
ACCOUNT_ACTION = "org.appmage.account.manage-machine"
MARKER = pathlib.Path("/run/appmage/machine-agent/enrolled")
# The machine-wide enrolment every person's session reads (one computer, one account):
# which account, never a token. STATE itself stays 0700 appmage-agent.
PUBLIC = pathlib.Path("/var/lib/appmage/machine-enrollment.json")
# The machine id this computer last gave up, for every session to read: a person's own copy of that
# enrolment, in a home that was closed at the time, is dropped at their next login. Gone at a join.
REMOVED = pathlib.Path("/var/lib/appmage/machine-removed.json")
# The installer's one-time approval for the installed system's first join:
# the administrator the install created approved joining the account on the installer's Review
# (a sign-in that allowed "join the computer you install"). Written root-owned 0600 by
# appmage-installerd (write_install_join_approval) on the target's var, bound to the first
# person's uid and to the carried account (subscriptionId, portal). Accepted ONLY by the dedicated
# verb RemoteAgentEnrollInstall (enroll_install), from that uid's session agent, within
# INSTALL_JOIN_APPROVAL_MAX_AGE_S, while the computer is in no account; spent on the first
# attempt whatever its outcome; gone when the computer leaves.
INSTALL_JOIN_APPROVAL = pathlib.Path("/var/lib/appmage/install-join-approval.json")
INSTALL_JOIN_APPROVAL_MAX_AGE_S = 24 * 3600


def _not_authorized(message):
    return dbus.exceptions.DBusException(message, name="org.appmage.Root1.Error.NotAuthorized")


def take_install_join_approval(path=None):
    """Read the approval (O_NOFOLLOW, fstat on the same descriptor: a root-owned 0600 regular file
    of at most 4 KiB) and remove it at once, whatever it holds. Returns its JSON object or None."""
    import stat as _stat
    path = pathlib.Path(path or INSTALL_JOIN_APPROVAL)
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | getattr(os, "O_NONBLOCK", 0))
    except OSError:
        return None
    data = None
    try:
        info = os.fstat(fd)
        if _stat.S_ISREG(info.st_mode) and info.st_uid == 0 and not _stat.S_IMODE(info.st_mode) & 0o077 and info.st_size <= 4096:
            raw = os.read(fd, 4097)
            if len(raw) <= 4096:
                parsed = json.loads(raw.decode("utf-8"))
                data = parsed if isinstance(parsed, dict) else None
    except (OSError, ValueError, UnicodeDecodeError):
        data = None
    finally:
        os.close(fd)
        _forget_install_join_approval(path)
    return data


def agent_manager_belongs_to_portal(agent_manager_url, portal_url):
    """The machine agent's manager must be the portal's own (same host) or a sibling under the
    portal's domain (agent-dev.appmage.online beside osportal-dev.appmage.online), never over a
    weaker scheme than the portal. An address is only ever its own host."""
    import ipaddress
    from urllib.parse import urlsplit
    try:
        agent, portal = urlsplit(str(agent_manager_url or "")), urlsplit(str(portal_url or ""))
        agent_host, portal_host = (agent.hostname or "").lower(), (portal.hostname or "").lower()
    except ValueError:
        return False
    if agent.scheme not in ("http", "https") or portal.scheme not in ("http", "https") or not agent_host or not portal_host:
        return False
    if portal.scheme == "https" and agent.scheme != "https":
        return False
    if agent_host == portal_host:
        return True
    for host in (agent_host, portal_host):
        try:
            ipaddress.ip_address(host)
            return False
        except ValueError:
            pass
    agent_parts, portal_parts = agent_host.split("."), portal_host.split(".")
    return len(agent_parts) >= 3 and len(portal_parts) >= 3 and agent_parts[-2:] == portal_parts[-2:] \
        and agent_parts[1:] == portal_parts[1:]


def install_join_matches(approval, uid, config, now=None):
    """Whether APPROVAL covers this first join: same uid, the carried account's subscription and
    portal, not older than INSTALL_JOIN_APPROVAL_MAX_AGE_S, and the computer in no account."""
    import time as _time
    if not isinstance(approval, dict):
        return False
    try:
        created = int(approval.get("createdAt") or 0)
        same_uid = int(approval.get("uid", -1)) == int(uid)
    except (TypeError, ValueError):
        return False
    current = _time.time() if now is None else now
    subscription = str(approval.get("subscriptionId") or "")
    portal = str(approval.get("portalUrl") or "").rstrip("/")
    return (same_uid and created > 0 and 0 <= current - created <= INSTALL_JOIN_APPROVAL_MAX_AGE_S
            and bool(subscription) and subscription == str(config.get("subscriptionId") or "")
            and bool(portal) and portal == str(config.get("portalUrl") or "").rstrip("/")
            and agent_manager_belongs_to_portal(config.get("agentManagerUrl"), portal)
            and not _current_subscription())


def _forget_install_join_approval(path=None):
    try:
        pathlib.Path(path or INSTALL_JOIN_APPROVAL).unlink()
    except FileNotFoundError:
        pass
    except OSError as error:
        LOG.warning("the first join's approval could not be removed: %s", error)


def _current_subscription():
    try:
        return str(json.loads((STATE / "agent-config.json").read_text()).get("subscriptionId") or "")
    except (FileNotFoundError, ValueError, OSError):
        return ""


def enrolled_manager():
    """The address of the server this computer enrolled with, or "" when it is in no account."""
    try:
        config = json.loads((STATE / "agent-config.json").read_text())
    except (FileNotFoundError, ValueError, OSError):
        return ""
    address = config.get("agentManagerUrl") if isinstance(config, dict) else None
    return address if isinstance(address, str) and address.startswith(("http://", "https://")) else ""


def _public_summary(config):
    summary = {
        "machineId": str(config["machineId"]),
        "subscriptionId": str(config["subscriptionId"]),
        "portalUrl": str(config.get("portalUrl") or ""),
        "accountName": str(config.get("accountName") or ""),
    }
    return summary


def _write_atomic(target, content, mode):
    fd, temporary = tempfile.mkstemp(prefix=f".{target.name}.", dir=target.parent)
    try:
        with os.fdopen(fd, "w") as output:
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
        os.chmod(temporary, mode)
        os.replace(temporary, target)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


class MachineAgentOperations:
    def __init__(self, service):
        self.service = service

    def write_enrollment(self, config, token):
        required = ("machineId", "subscriptionId", "agentManagerUrl")
        if any(not str(config.get(key, "")).strip() for key in required):
            raise dbus.exceptions.DBusException(
                "Machine agent enrollment is incomplete.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        if not str(config["agentManagerUrl"]).startswith(("http://", "https://")):
            raise dbus.exceptions.DBusException(
                "Agent manager URL must use HTTP or HTTPS.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        token = str(token).strip()
        if not token or len(token) > 16384:
            raise dbus.exceptions.DBusException(
                "Machine agent token is invalid.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        # One computer, one account (§21 #4): a join for another subscription never
        # replaces this one. A local administrator leaves the account first (clear, polkit-gated).
        current = _current_subscription()
        if current and current != str(config["subscriptionId"]):
            raise dbus.exceptions.DBusException(
                "This computer is joined to another AppMage Account. An administrator of this computer leaves that account first.",
                name="org.appmage.Root1.Error.OtherAccount",
            )
        agent = pwd.getpwnam("appmage-agent")
        STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chown(STATE, agent.pw_uid, agent.pw_gid)
        os.chmod(STATE, 0o700)
        for name, content in (
            ("agent-config.json", json.dumps(config, indent=2) + "\n"),
            ("agent-token", token + "\n"),
        ):
            target = STATE / name
            fd, temporary = tempfile.mkstemp(prefix=f".{name}.", dir=STATE)
            try:
                with os.fdopen(fd, "w") as output:
                    output.write(content)
                    output.flush()
                    os.fsync(output.fileno())
                os.chown(temporary, agent.pw_uid, agent.pw_gid)
                os.chmod(temporary, 0o600)
                os.replace(temporary, target)
            finally:
                if os.path.exists(temporary):
                    os.unlink(temporary)
        appmage_modes.folder(PUBLIC.parent, 0o755)
        REMOVED.unlink(missing_ok=True)
        _write_atomic(PUBLIC, json.dumps(_public_summary(config), indent=2) + "\n", 0o644)
        appmage_modes.folder(MARKER.parent, 0o755)
        MARKER.write_text("enrolled\n")
        os.chmod(MARKER, 0o644)
        self.service.run_command(
            ["systemctl", "restart", "appmage-machine-agent.service"], timeout=30
        )
        self._mesh_reconcile("joined")
        return {"ok": True, "machineId": str(config["machineId"])}

    def _mesh_reconcile(self, reason):
        """Joining an account turns the mesh on (no further step), leaving turns it off,
        unless an administrator chose otherwise (MeshOperations.desired)."""
        mesh = getattr(self.service, "mesh", None)
        return mesh.reconcile(reason) if mesh is not None else {"ok": True}

    def authorize_account_change(self, _sender):
        """Asked before any machine-level account change the portal carries out (release,
        remote-login entries): an administrator of this computer approved it recently. The
        authorization table has checked that when this runs."""
        return json.dumps({"ok": True, "action": ACCOUNT_ACTION})

    def enroll(self, config_json, token, sender):
        config = self._config(config_json)
        result = self.write_enrollment(config, token)
        # A join by an administrator also ends any first-join approval left from the install.
        _forget_install_join_approval()
        return json.dumps(result)

    def enroll_install(self, config_json, token, sender):
        """The installed system's first join (RemoteAgentEnrollInstall): only from the session
        agent of the person the install created, only with the installer's approval for this
        account and portal. The approval is spent before anything else is checked."""
        approval = take_install_join_approval()
        config = self._config(config_json)
        uid = self.service.sender_uid(sender)
        if not install_join_matches(approval, uid, config):
            LOG.warning("first join refused: no matching installation approval (uid %s)", uid)
            raise _not_authorized("This join was not approved by this computer's installation. An administrator joins it in Settings.")
        result = self.write_enrollment(config, token)
        LOG.info("first join of this computer approved by its installation (uid %s)", uid)
        return json.dumps({**result, "approvedBy": "installation"})

    @staticmethod
    def _config(config_json):
        try:
            config = json.loads(str(config_json))
        except Exception:
            config = None
        if not isinstance(config, dict):
            raise dbus.exceptions.DBusException(
                "Machine agent configuration must be JSON.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        return config

    def migrate(self, sender):
        uid = self.service.sender_uid(sender)
        if uid < 1000:
            raise dbus.exceptions.DBusException(
                "Migration requires the enrolled desktop user.",
                name="org.appmage.Root1.Error.NotAuthorized",
            )
        try:
            # The account's own state folder (appmage_user_dirs.py): in its home since 0.3.
            # Root reads them from a tree the account controls: never through a link or a FIFO,
            # only the account's own regular files (appmage_user_dirs._read_small).
            source = pathlib.Path(appmage_user_dirs.resolve(uid)["appState"])
            config = json.loads(appmage_user_dirs._read_small(str(source / "agent-config.json"), uid=uid))
            token = appmage_user_dirs._read_small(str(source / "agent-token"), uid=uid)
        except Exception as error:
            raise dbus.exceptions.DBusException(
                f"Legacy enrollment is unavailable: {error}",
                name="org.appmage.Root1.Error.NotFound",
            )
        return json.dumps(self.write_enrollment(config, token))

    def clear(self, sender):
        self.service.run_command(
            ["systemctl", "stop", "appmage-machine-agent.service"], timeout=30
        )
        self._forget_enrollment(need_record=False)
        self._mesh_reconcile("left-account")
        return json.dumps({"ok": True})

    @staticmethod
    def _forget_enrollment(need_record=True):
        """Everything Root1 keeps of the enrolment. Repeating it after a failure finishes it.
        Without ``need_record`` a full disk doesn't stop a person from leaving."""
        try:
            machine = str(json.loads(PUBLIC.read_text()).get("machineId") or "")
        except (OSError, ValueError, AttributeError):
            machine = ""  # already gone: what an earlier try recorded stays
        if machine:
            try:
                _write_atomic(REMOVED, json.dumps({"machineId": machine}) + "\n", 0o644)
            except OSError as error:
                if need_record:
                    raise
                LOG.warning("the enrolment given up could not be recorded: %s", error)
        for path in (STATE / "agent-config.json", STATE / "agent-token", MARKER, PUBLIC, INSTALL_JOIN_APPROVAL):
            path.unlink(missing_ok=True)

    def removed(self, _sender):
        """The account removed this computer (agent-connection-protocol.md, de-enroll-machine).
        Called by the machine agent on the portal's command; gated by its own action
        org.appmage.machine-removed.clear, which only appmage-agent has. Takes no input. The same as
        ``clear``, but the agent's service keeps running: it still has to answer the portal, and then
        waits without a connection. ``failed`` names the steps that are not done; repeating the call
        finishes them."""
        failed = []
        try:
            self._forget_enrollment()
        except OSError as error:
            LOG.error("the enrolment could not be removed: %s", error)
            failed.append("enrolment")
        else:  # the mesh follows the enrolment: with it still there, it would stay on
            mesh = getattr(self.service, "mesh", None)
            if not self._mesh_reconcile("removed-by-account").get("ok") or not (mesh is None or mesh.is_off()):
                failed.append("mesh")
        LOG.warning("the account removed this computer: %s", f"not done: {', '.join(failed)}" if failed else "done")
        return json.dumps({"ok": not failed, "failed": failed})

    def lost_lock(self, sender):
        """The account reported this computer lost (disk-encryption-and-home-storage.md §5.6,
        machine-groups-and-sync.md §22.2). Called by the machine agent on the portal's
        "machine-lost" verdict; gated by its own action org.appmage.machine-lost.lock (only
        appmage-agent without a prompt; an active local administrator authenticates). Takes no
        input. In order, each step running even if an earlier one failed:
        1. lock the screen of everybody who is signed in;
        2. on a protected install, wipe the drive's TPM2 slot (the next startup needs the recovery
           key) and record it;
        3. on a protected install, power off after a one-minute notice: the only way the drive's
           key leaves memory.
        The result names each step's outcome, never a tool's output."""
        try:
            sessions = "locked" if lock_screens(people_sessions()) else "failed"
        except (OSError, subprocess.SubprocessError, ValueError):
            sessions = "failed"
        if sessions == "failed":
            LOG.error("machine-lost lock step sessions failed")
        disk = getattr(self.service, "disk_protection", None)
        if disk is None:
            tpm, poweroff = "failed", "skipped"
        else:
            try:
                tpm, poweroff = disk.lost()
            except Exception as error:  # noqa: BLE001 - every step is reported, none is skipped
                LOG.error("machine-lost disk steps failed (%s)", type(error).__name__)
                tpm, poweroff = "failed", "skipped"
        LOG.warning("computer reported lost: sessions %s, tpm %s, poweroff %s", sessions, tpm, poweroff)
        ok = sessions == "locked" and tpm in ("wiped", "not-encrypted")
        return json.dumps({"ok": ok, "sessions": sessions, "tpm": tpm, "poweroff": poweroff})
