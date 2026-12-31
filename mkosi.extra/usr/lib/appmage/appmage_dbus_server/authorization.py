"""Who may call which Root1 method: one table, checked by root.

Every ``org.appmage.Root1`` method has exactly one entry in ``TABLE``. ``enforce`` wraps the
exported methods so the check runs before the method's own code; a method without an entry is
refused. A module whose answer depends on the request (whose record, whose account) asks again with
``service.require(sender, RULE)`` and one of the named rules below. Nothing else in Root1 talks to
polkit, tests who the caller is, or reads the administrator window.

What root checks itself, for each class:

- the caller's UID, from the kernel through the system bus;
- for the desktop, that the caller is that person's session agent (pinned process, exact unit);
- for ``administrator`` and ``one-time``, that the account is an administrator of this computer and
  that an approval of one of the rule's scopes is open. Only elevation.py opens one, after root's
  own check of that account's password.

The rule and the reasons: project/docs/architecture/specs/privilege-elevation-and-root-execution.md.
``scripts/check-root1-authorization.py`` fails the build and ``just sync`` on a method without a class.

Root1 never waits on its main loop: polkit is asked without waiting (it may be asking a person for a
password), and a slow method runs in its lane (``LANES``, lanes.py).
"""
from __future__ import annotations

import functools
import grp
import json
import logging
import os
import pwd
import threading
import time
from dataclasses import dataclass

import dbus

from . import agent_jobs, owner_identity, polkit, remote_state
from .lanes import Lanes, on_main, tell_main

LOG = logging.getLogger("appmage-dbus-server.authorization")

# The classes.
PUBLIC_READ = "public-read"      # anyone on this computer; needs a reason
OWN_RESOURCE = "own-resource"    # the method resolves the record and checks its owner, or the reason says how it stays with the caller
USER_FIRST = "user-first"        # the person's own business: no password. Any account can call it; the reason says why that is harmless
EVERYONE = "everyone"            # changes the computer for everybody: the person at its screen while nobody else is signed in, else an administrator
ADMINISTRATOR = "administrator"  # an administrator, with an open approval
ONE_TIME = "one-time"            # an administrator, with an approval used up by this one call
SERVICE = "service"              # a system service's own UID (or root)
GREETER = "greeter"              # the login screen's UID

# Callers other than the person's session agent.
REFUSED = "refused"              # only the session agent may call
POLKIT = "polkit"                # polkit decides; for an administrator action it asks for the password

SESSION_AGENT_EXE = "/usr/bin/appmage-session-agent"
SESSION_AGENT_CGROUP = "/user.slice/user-{uid}.slice/user@{uid}.service/app.slice/appmage-session-agent.service"
# How long an approval lasts.
APPROVAL_MS = 15 * 60 * 1000
SCOPE_MS = {"agent.run-privileged": 5 * 60 * 1000, "disk.recovery-key": 2 * 60 * 1000}
ROOT_JOBS = "agent.run-privileged"


def since_start_ms():
    """Time since the computer's start, its sleep included. Nobody can set it, unlike the clock of the day."""
    return int(time.clock_gettime(time.CLOCK_BOOTTIME) * 1000)


@dataclass(frozen=True)
class Rule:
    access: str
    action: str | None = None    # the polkit action
    reason: str = ""             # why this class (required for public-read)
    others: str = REFUSED        # callers that are not the session agent
    scopes: tuple = ()           # administrator: the approvals that cover it
    scope: str | None = None     # one-time: the approval it uses up
    user: str | None = None      # service: the account it runs as
    administrators: bool = False  # service: also a person who is an administrator, as polkit decides
    human_only: bool = False     # never the Assistant's root job
    decide: object = None        # (service, sender, *arguments) -> Rule, when the request decides


def public(reason):
    return Rule(PUBLIC_READ, reason=reason)


def own(reason=""):
    return Rule(OWN_RESOURCE, reason=reason)


def user_first(action, **more):
    return Rule(USER_FIRST, action, **more)


def everyone(action, *scopes, **more):
    return Rule(EVERYONE, action, scopes=scopes, **more)


def administrator(action, *scopes, **more):
    return Rule(ADMINISTRATOR, action, scopes=scopes, **more)


def one_time(action, scope):
    return Rule(ONE_TIME, action, scope=scope, others=POLKIT)


def service(user, action=None, **more):
    return Rule(SERVICE, action, user=user, **more)


# Rules a module asks for once it knows the record.
STORAGE_ADMIN = administrator("org.appmage.storage.manage", "storage.manage", "security.manage", "interaction.respond")
SECURITY_ADMIN = administrator("org.appmage.security.manage", "security.manage", "interaction.respond")
INTERACTION_OWN = user_first("org.appmage.interactions.respond")
JOB_CANCEL = user_first("org.appmage.jobs.cancel")
DOWNLOAD_CONTROL = user_first("org.appmage.download.cancel")

USER_ADMIN = administrator("org.appmage.user.manage", "settings.system")
USER_SELF = user_first("org.appmage.user.manage")
USER_ERASE = administrator("org.appmage.user.manage", "settings.system", "disk.manage", others=POLKIT, human_only=True)


def user_manage(root, sender, action="", username="", payload="{}"):
    """One's own name, shell and password are one's own business (the password needs the current
    one, users.begin). Everything else about an account is an administrator's."""
    if str(action) == "remove":
        try:
            if json.loads(str(payload) or "{}").get("erase", False) is not False:
                return USER_ERASE
        except (ValueError, AttributeError):
            pass  # not an object: users.begin refuses it
    if str(action) in ("profile", "password") and is_own_account(username, root.sender_uid(sender)):
        return USER_SELF
    return USER_ADMIN


LOGIN_SCREEN_ADMIN = administrator("org.appmage.login-screen.manage", "settings.system")
LOGIN_SCREEN_THEME = user_first("org.appmage.login-screen.manage")


def is_login_theme(payload):
    """Whether the request changes light or dark and nothing else."""
    try:
        request = json.loads(str(payload))
        return isinstance(request, dict) and set(request) == {"settings"} and set(request["settings"]) == {"theme"}
    except (ValueError, TypeError, RecursionError):
        return False


def login_screen(_root, _sender, payload=""):
    """The login screen follows light or dark of the person at this computer (login_screen.set asks logind).
    What it shows and who it offers is an administrator's."""
    return LOGIN_SCREEN_THEME if is_login_theme(payload) else LOGIN_SCREEN_ADMIN


def sign_in_photo_remove(root, sender, whose=""):
    """One's own photo is one's own business; somebody else's is an administrator's."""
    return LOGIN_SCREEN_THEME if str(whose) in ("", str(root.sender_uid(sender))) else LOGIN_SCREEN_ADMIN


_UPDATE = user_first("org.appmage.system.update", others=POLKIT,
                     reason="looking for an update and reading its state changes nothing on this computer")
# Automatic updates start from a root timer, which polkit never asks.
_UPDATE_CHANGE = administrator("org.appmage.system.update.apply", "settings.system", others=POLKIT)
_REMOTE_SESSION = service("appmage-agent", "org.appmage.remote-session.control", administrators=True)
_SHOWN_DESKTOP = own("the session shows the caller's own desktop")


def remote_session_close(root, sender, session_id=""):
    """Ending is always open to the person whose desktop the session shows, as root recorded it. Everyone else
    ends one as they would open it."""
    try:
        shown = remote_state.read(remote_state.session_dir(session_id)).get("uid")
    except (OSError, ValueError):
        shown = None  # no such session, or not one that root wrote
    uid = root.sender_uid(sender)
    return _SHOWN_DESKTOP if uid >= 1000 and type(shown) is int and shown == uid else _REMOTE_SESSION


_SUBSYSTEM_SCOPES = ("settings.system", "app.install", "app.remove")
_FIREWALL = administrator("org.appmage.firewall.manage", "firewall.manage")
_DISK = administrator("org.appmage.disk.manage", "disk.manage")
_SUBSYSTEM = administrator("org.appmage.subsystem.install", *_SUBSYSTEM_SCOPES)
_MESH = administrator("org.appmage.mesh.manage", "mesh.manage", others=POLKIT)
_ACCOUNT = administrator("org.appmage.account.manage-machine", "account.machine", others=POLKIT)
_CONTENT = user_first("org.appmage.apps.content", reason="only the caller's own installed apps, by its verified account")
_MOUNT = user_first("org.appmage.apps.mount", reason="only under the caller's own UID; the image is checked by root")
_OWN = own()

TABLE = {
    # Jobs, platform, disks, interactions
    "JobList": _OWN,
    "JobGet": _OWN,
    "JobCancel": _OWN,
    "PlatformGetState": public("what this computer can do; nothing about a person"),
    "PlatformRefresh": public("re-reads the same platform state"),
    "DiskInventoryGet": public("the drives of this computer, as lsblk shows them"),
    "DiskInventoryRefresh": public("re-reads the same drive list"),
    "CacheAccounts": own("the caller's own cache size; an administrator sees every account's"),
    "CacheClear": administrator("org.appmage.disk.manage", "disk.manage", others=POLKIT),
    "RemovableMedia": user_first("org.appmage.media.removable",
                                 reason="only a disk plugged in from outside that the system does not use, by the person at this computer's own screen"),
    "DiskFormat": _DISK,
    "DiskBtrfs": _DISK,
    "InteractionList": _OWN,
    "InteractionGet": _OWN,
    "InteractionRespond": _OWN,
    # Security
    "SecurityEventList": _OWN,
    "SecurityEventGet": _OWN,
    "SecurityEventDelete": _OWN,
    "SecurityEventRelease": _OWN,
    "SecurityConfigGet": public("which kinds of files are scanned"),
    "SecurityConfigSet": SECURITY_ADMIN,
    "SecurityScanRestore": _OWN,
    "SecuritySignaturesRefresh": SECURITY_ADMIN,
    # Storage
    **{name: _OWN for name in (
        "StorageAccountList", "StorageAccountGet", "StorageAccountAdd", "StorageAccountImportStaged",
        "StorageAccountValidate", "StorageAccountRevoke", "StorageAccountSyncState",
        "StorageDriveList", "StorageDriveGet", "StorageDriveCreate", "StorageDriveSetEnabled",
        "StorageDriveRefresh", "StorageDriveUploads", "StorageDriveSetAssignments", "StorageDriveRemove",
        "StorageDriveRemoveAnyway", "StorageUploadsWaiting",
        "SyncPolicyList", "SyncPolicyGet", "SyncPolicyCreate", "SyncPolicyCreateBatch",
        "SyncPolicyInitialize", "SyncPolicyRun", "SyncPolicySetEnabled", "SyncPolicyRemove",
        "HomeSyncList", "HomeSyncGet", "HomeSyncCreate", "HomeSyncInitialize", "HomeSyncRun",
        "HomeSyncSetEnabled",
        "BackupList", "BackupGet", "BackupCreate", "BackupInitialize", "BackupRun", "BackupSetEnabled",
        "BackupRemove", "BackupRefreshSnapshots", "BackupMaintain", "BackupCheck",
        "BackupAddRecoveryKey", "BackupRestoreStage", "BackupRestoreRelease", "BackupBrowseOpen",
        "BackupBrowseClose")},
    # Network
    "FirewallGet": public("the firewall policy of this computer"),
    "FirewallConfigure": _FIREWALL,
    "FirewallApply": _FIREWALL,
    "FirewallSetMeshAcl": service("appmage-mesh", "org.appmage.mesh.manage"),  # and exactly meshd: mesh.set_acl
    "MeshSetEnabled": _MESH,
    "MeshLeave": _MESH,
    "MachinesNetworkIsolate": administrator("org.appmage.machines.network", "machines.network", others=POLKIT),
    "OwnImageRecord": service("appmage-agent", "org.appmage.machines.own-image", administrators=True),
    "OwnImageForget": administrator("org.appmage.machines.network", "machines.network", others=POLKIT),
    "RemoteLoginGet": public("whether remote login is on"),
    "RemoteLoginSet": administrator("org.appmage.remote-login.manage", "firewall.manage"),
    "NetworkConfigure": administrator("org.appmage.network.configure", "settings.system"),
    # Printers (printers.py)
    "PrinterDiscover": user_first(None, reason="looks which printers are there; it changes nothing"),
    "PrinterManage": administrator("org.appmage.printers.manage", "settings.system"),
    # Apps and the Assistant
    "SignInScaleSet": user_first("org.appmage.display.sign-in-scale",
                                 reason="only how big the sign-in screen looks, from this computer's own screen"),
    "SetPowerMode": user_first("org.appmage.power.mode",
                               reason="performance, balanced or power saver, by the person at this computer's own screen"),
    "MonitorBrightness": user_first("org.appmage.display.brightness",
                                    reason="only how bright an external monitor is, from this computer's own screen"),
    "LoginScreenSet": Rule(ADMINISTRATOR, "org.appmage.login-screen.manage", decide=login_screen),
    "LoginScreenPictureSet": LOGIN_SCREEN_ADMIN,
    "SignInPhotoSet": user_first("org.appmage.login-screen.manage", reason="the caller's own photo, named by their UID"),
    "SignInPhotoRemove": Rule(ADMINISTRATOR, "org.appmage.login-screen.manage", decide=sign_in_photo_remove),
    "AppImageContent": _CONTENT,
    "OpenAppImageForUpdate": _CONTENT,
    "MountAppImage": _MOUNT,
    "UnmountAppImage": _MOUNT,
    "AppImageList": own("only the mounts under the caller's own UID"),
    "RunAgentTerminal": administrator("org.appmage.agent.run-privileged", ROOT_JOBS),  # and the approved job: agent_commands.start
    "SignalAgentTerminal": user_first(None, reason="stops the caller's own running job (agent_commands.signal)"),
    "AndroidBox": user_first("org.appmage.android.use",
                             reason="one person's at a time: root's lease names the account, and only it changes its Box"),
    # Subsystems and processes
    "List": public("the installed subsystems"),
    "Status": public("one subsystem's state"),
    "Install": _SUBSYSTEM,
    "Update": _SUBSYSTEM,
    "Uninstall": _SUBSYSTEM,
    "SetEnabled": administrator("org.appmage.subsystem.enable", *_SUBSYSTEM_SCOPES),
    "Control": administrator("org.appmage.subsystem.control", *_SUBSYSTEM_SCOPES, others=POLKIT),
    "Reset": administrator("org.appmage.subsystem.reset", *_SUBSYSTEM_SCOPES),
    "KillProcess": administrator("org.appmage.system-monitor.control", "system.monitor.all"),
    "KillProcessVerified": administrator("org.appmage.system-monitor.control", "system.monitor.all"),
    # Updates and downloads
    **{name: _UPDATE for name in (
        "CheckForUpdate", "UpdateStatus", "GetUpdatePreferences", "GetUpdateHistory")},
    **{name: _UPDATE_CHANGE for name in ("StartUpdate", "CancelUpdate")},
    # Restarting into what is already prepared and verified: like a restart.
    "ApplyPendingUpdate": everyone("org.appmage.system.update.apply", "settings.system", others=POLKIT),
    "SetUpdatePreferences": administrator("org.appmage.system.update.policy", "settings.system", others=POLKIT),
    "SystemUpdateFinalizeResult": service("root"),
    "SystemUpdateMarkBootResult": service("root"),
    "GetSystemMode": public("live or installed"),
    "DownloadProviders": public("the kinds of transfer this version knows"),
    "DownloadCreate": user_first("org.appmage.download.create",
                                 reason="a plain web transfer into the download cache, owned by the caller"),
    # The stores every account reads (shared_store.py)
    "SharedAssetAdd": user_first("org.appmage.download.create",
                                 reason="stored under the SHA-256 of what the caller could read, so it changes no other entry"),
    "SharedModelAdd": user_first("org.appmage.download.create",
                                 reason="only a file whose hash the catalogue of this image lists; it is the same for everyone"),
    "SharedModelRemove": _OWN,
    "DownloadGet": _OWN,
    "DownloadList": _OWN,
    "DownloadCancel": _OWN,
    "DownloadPause": _OWN,
    "DownloadResume": _OWN,
    # This computer's account and remote sessions
    "RemoteAgentEnroll": _ACCOUNT,
    "RemoteAgentEnrollInstall": user_first("org.appmage.account.manage-machine",
                                           reason="the first join, on the installer's own approval (machine_agent)"),
    "RemoteAgentMigrate": _ACCOUNT,
    "RemoteAgentClear": _ACCOUNT,
    "MachineAccountAuthorize": _ACCOUNT,
    "MachineLostLock": service("appmage-agent", "org.appmage.machine-lost.lock", administrators=True),
    "MachineRemoved": service("appmage-agent", "org.appmage.machine-removed.clear"),
    **{name: _REMOTE_SESSION for name in (
        "RemoteSessionCreate", "RemoteSessionReconnect", "RemoteSessionResize",
        "RemoteSessionList", "RemoteSessionSwitchConsoleUser", "RemoteSessionLogoutConsoleUser",
        "RemoteSessionLockConsoleUser", "RemoteSessionReboot", "RemoteSessionPoweroff")},
    "RemoteSessionsHere": own("only the sessions that show the caller's own desktop; no tokens"),
    "RemoteSessionClose": Rule(SERVICE, _REMOTE_SESSION.action, user="appmage-agent", administrators=True,
                               decide=remote_session_close),
    # Accounts, this computer's settings, its drive
    "UserManage": Rule(ADMINISTRATOR, "org.appmage.user.manage", decide=user_manage),
    "GroupManage": USER_ADMIN,
    "RemovedAccountsList": own("an empty list for anyone who is not an administrator"),
    "RemovedAccountErase": USER_ERASE,
    "UsersSetHomeLimit": administrator("org.appmage.users.home-limit", "settings.system", others=POLKIT),
    "ConfigureAutologin": administrator("org.appmage.system.configure", "settings.system"),
    "SetClock": administrator("org.appmage.system.configure", "settings.system"),
    "SetAutomaticTime": administrator("org.appmage.system.configure", "settings.system"),
    "SetAiDevicePolicy": administrator("org.appmage.system.configure", "settings.system", others=POLKIT),
    "GetPortalUrl": public("which portal this computer uses; every component needs it"),
    "SetPortalUrl": administrator("org.appmage.system.portal.policy", "settings.system", others=POLKIT),
    "DiskProtectionStatus": public("whether the drive is encrypted; never a key"),
    "DiskRecoveryKeyShow": one_time("org.appmage.disk.recovery-key.show", "disk.recovery-key"),
    "DiskRecoveryKeyRotate": one_time("org.appmage.disk.recovery-key.rotate", "disk.recovery-key"),
    "DiskTpmReseal": one_time("org.appmage.disk.tpm.reseal", "disk.recovery-key"),
    "DiskRecoveryPasswordReset": Rule(GREETER, reason="proven by this computer's recovery key"),
    # The approval itself
    "SessionElevationAuthenticate": user_first(
        None, reason="root checks the role and the password itself before it opens anything (elevation.py)"),
    "SessionElevationRevoke": user_first(None, reason="only closes or shortens the caller's own approvals"),
}

# The polkit actions anyone gets without a password, in any session, and why. The gate compares this
# with the policy files.
OPEN_ACTIONS = {
    "org.appmage.system.update": "looking for an update and reading its state changes nothing on this computer",
}

# Slow methods and the lane each one runs in. One lane does one thing at a time.
LANES = {
    **{name: "subsystems" for name in ("Install", "Update", "Uninstall", "SetEnabled", "Control", "Reset")},
    # Answered while a subsystem is being installed.
    **{name: "subsystem-state" for name in ("List", "Status")},
    **{name: "updates" for name in (
        "CheckForUpdate", "StartUpdate", "CancelUpdate", "ApplyPendingUpdate", "SetUpdatePreferences",
        "SystemUpdateFinalizeResult", "SystemUpdateMarkBootResult")},
    **{name: "storage" for name in (
        "StorageAccountSyncState", "StorageDriveCreate", "StorageDriveSetEnabled", "StorageDriveRefresh",
        "StorageDriveSetAssignments", "StorageDriveRemove", "StorageDriveRemoveAnyway")},
    **{name: "backup" for name in (
        "BackupRemove", "BackupSetEnabled", "BackupBrowseOpen", "BackupBrowseClose")},
    # They stop the job that is running and wait for it.
    **{name: "sync" for name in ("SyncPolicySetEnabled", "SyncPolicyRemove")},
    # The worker's unit waits for the network, and so does systemd's answer.
    **{name: "downloads" for name in ("DownloadCreate", "DownloadResume")},
    # Beside the lane of what they stop.
    **{name: "job-signals" for name in ("JobCancel", "DownloadCancel", "DownloadPause")},
    "SecuritySignaturesRefresh": "security",
    "SharedAssetAdd": "shared-assets",
    "SharedModelRemove": "shared-models",
    **{name: "firewall" for name in (
        "FirewallGet", "FirewallConfigure", "FirewallApply", "FirewallSetMeshAcl", "RemoteLoginGet", "RemoteLoginSet")},
    "MachinesNetworkIsolate": "machines-network",
    **{name: "own-images" for name in ("OwnImageRecord", "OwnImageForget")},
    **{name: "printers" for name in ("PrinterDiscover", "PrinterManage")},
    **{name: "drives" for name in (
        "DiskInventoryGet", "DiskInventoryRefresh", "DiskFormat", "DiskBtrfs")},
    **{name: "cache" for name in ("CacheAccounts", "CacheClear")},
    **{name: "settings" for name in ("NetworkConfigure", "ConfigureAutologin", "SetClock", "SetAutomaticTime")},
    "SetPowerMode": "power-mode",
    "AndroidBox": "android",
    # A monitor answers slowly, or not at all.
    "MonitorBrightness": "monitor-brightness",
    **{name: "app-images" for name in ("MountAppImage", "UnmountAppImage", "OpenAppImageForUpdate")},
    **{name: "accounts" for name in ("GroupManage", "UsersSetHomeLimit")},
    **{name: "drive-keys" for name in (
        "DiskRecoveryKeyShow", "DiskRecoveryKeyRotate", "DiskTpmReseal", "DiskRecoveryPasswordReset")},
    **{name: "machine-account" for name in (
        "RemoteAgentEnroll", "RemoteAgentEnrollInstall", "RemoteAgentMigrate", "RemoteAgentClear", "MachineLostLock",
        "MachineRemoved")},
    # The sign on the screen has a lane to itself: it comes and goes in time while a session starts or ends, and while
    # the list of every session waits for a program.
    "RemoteSessionsHere": "remote-session-sign",
    "RemoteSessionList": "remote-session-list",
    **{name: "remote-sessions" for name in (
        "RemoteSessionCreate", "RemoteSessionClose", "RemoteSessionReconnect", "RemoteSessionResize",
        "RemoteSessionSwitchConsoleUser", "RemoteSessionLogoutConsoleUser", "RemoteSessionLockConsoleUser",
        "RemoteSessionReboot", "RemoteSessionPoweroff")},
}
# Methods that start a program but stay on the main loop, and why that is short. check-root1-authorization.py reads
# their code too: they may only tell systemd to start or signal a unit, and not wait for what it does.
_HANDED_OVER = "hands the work to a systemd unit that says at once whether it started"
BRIEF = {
    **{name: "answers from the state it keeps; a scan that waited is only told to start" for name in (
        "PlatformGetState", "PlatformRefresh")},
    "SignalAgentTerminal": "tells systemd to signal the caller's own job",
    **{name: _HANDED_OVER for name in (
        "SecurityScanRestore", "StorageAccountAdd",
        "StorageAccountImportStaged", "StorageAccountValidate", "SyncPolicyInitialize", "SyncPolicyRun",
        "HomeSyncInitialize", "HomeSyncRun", "BackupCreate",
        "BackupInitialize", "BackupRun", "BackupRefreshSnapshots", "BackupMaintain",
        "BackupCheck", "BackupAddRecoveryKey", "BackupRestoreStage", "BackupRestoreRelease",
        "SharedModelAdd")},
}
# Several people asking for the same thing at once get one answer.
SHARED = {"CheckForUpdate"}

ONE_TIME_SCOPES = {rule.scope for rule in TABLE.values() if rule.access == ONE_TIME}
SCOPES = {scope for rule in (*TABLE.values(), STORAGE_ADMIN, SECURITY_ADMIN, USER_ADMIN, USER_ERASE)
          for scope in rule.scopes}


def is_own_account(username, uid):
    try:
        return int(uid) != 0 and pwd.getpwnam(str(username)).pw_uid == int(uid)
    except (KeyError, ValueError):
        return False


def is_administrator(uid):
    """Root, or an account in the wheel group (as this computer has it now)."""
    try:
        user = pwd.getpwuid(int(uid))
        return user.pw_uid == 0 or grp.getgrnam("wheel").gr_gid in os.getgrouplist(user.pw_name, user.pw_gid)
    except (KeyError, OSError):
        return False


def refused(message="Administrator authentication is required."):
    return dbus.exceptions.DBusException(message, name="org.appmage.Root1.Error.NotAuthorized")


class RootAuthorization:
    """The one place Root1 decides. The service supplies ``bus``, ``authority`` and ``log``."""

    def start_authorization(self):
        self._approvals_lock = threading.RLock()
        # Open approvals, per person: {uid: {scope: (expiry in epoch ms, homed UUID of the account)}}.
        self._session_elevation = {}
        # The root jobs that were approved by their digest, each run once: {uid: {digest: (expiry,
        # homed UUID)}}. Without an entry the open agent.run-privileged approval covers a short series.
        self._root_jobs = {}
        # Approvals for one action, used up by it: {(uid, scope): (expiry, homed UUID)}. Separate
        # from the approvals above, which never open these actions.
        self._one_time_grants = {}
        self.lanes = Lanes()

    # Who is calling ----------------------------------------------------------------------------

    def sender_uid(self, sender):
        return on_main(lambda: int(self.bus.get_unix_user(sender)))

    def sender_pid(self, sender):
        return on_main(lambda: self._sender_pid(sender))

    def _sender_pid(self, sender):
        daemon = dbus.Interface(
            self.bus.get_object("org.freedesktop.DBus", "/org/freedesktop/DBus"),
            "org.freedesktop.DBus",
        )
        return int(daemon.GetConnectionUnixProcessID(sender))

    def session_agent_identity_error(self, sender):
        """None when the caller is that person's own session agent, else why not. The process is
        pinned as the bus recorded it, and its unit is compared whole."""
        try:
            wanted = SESSION_AGENT_CGROUP.format(uid=self.sender_uid(sender))
            executable, cgroup = agent_jobs.caller_process(self.bus, sender)
            if executable != SESSION_AGENT_EXE or cgroup != wanted:
                return "unexpected process identity"
        except Exception as error:  # noqa: BLE001 - a caller that can't be identified is not the agent
            return str(error) or type(error).__name__
        return None

    def is_session_agent(self, sender):
        return self.session_agent_identity_error(sender) is None

    def require_session_agent(self, sender):
        error = self.session_agent_identity_error(sender)
        if error is not None:
            LOG.warning("Rejected untrusted session-agent caller %s: %s", sender, error)
            raise refused("The request did not originate from the trusted desktop session agent.")

    def is_administrator(self, uid):
        return is_administrator(uid)

    def alone_at_screen(self, uid):
        """Whether UID is using this computer's own screen and nobody else is signed in, there or remotely.
        Not knowing counts as no."""
        try:
            return remote_state.people_signed_in() == {int(uid)} and self.sign_in_scale.at_this_computer(int(uid))
        except Exception as error:  # noqa: BLE001 - an administrator is asked instead
            LOG.warning("who is signed in could not be read: %s", error)
            return False

    # Approvals ---------------------------------------------------------------------------------

    def _open(self, entry, uid):
        try:
            expires_at, account, ends_at = entry
            # The approval was for this account, not for whoever has the UID next.
            return ends_at > since_start_ms() and expires_at > time.time() * 1000 and owner_identity.resolve(uid) == account
        except (TypeError, ValueError, owner_identity.IdentityUnavailable):
            return False

    def session_elevation_active(self, uid, scopes):
        with self._approvals_lock:
            approvals = self._session_elevation.get(int(uid)) or {}
            return any(self._open(entry, uid) for scope, entry in approvals.items()
                       if scope in scopes)

    def consume_one_time_grant(self, uid, scope):
        with self._approvals_lock:
            return self._open(self._one_time_grants.pop((int(uid), str(scope)), None), uid)

    def spend_root_job(self, uid, digest):
        """Whether the open approval covers this root job; a job approved by its digest runs once."""
        with self._approvals_lock:
            approved = self._root_jobs.get(int(uid))
            if approved is None:
                return self.session_elevation_active(uid, (ROOT_JOBS,))
            return self._open(approved.pop(digest, None), uid) and self.session_elevation_active(uid, (ROOT_JOBS,))

    def open_approval(self, uid, account, scopes, digests=None):
        """Only elevation.py calls this, after PAM accepted the password of ACCOUNT."""
        if owner_identity.resolve(uid) != account:
            raise refused("This account changed while its password was checked.")
        opened, entries = {}, {}
        with self._approvals_lock:
            # The time of day is what the session is told; the time since the start is what nobody can move.
            now, up = int(time.time() * 1000), since_start_ms()
            approvals = self._session_elevation.setdefault(int(uid), {})
            for scope in scopes:
                lasts = SCOPE_MS.get(scope, APPROVAL_MS)
                entry = (now + lasts, account, up + lasts)
                if scope in ONE_TIME_SCOPES:
                    self._one_time_grants[(int(uid), scope)] = entry
                elif scope in SCOPES:
                    approvals[scope] = entry
                else:
                    continue  # nothing in Root1 asks for it
                opened[scope], entries[scope] = entry[0], entry
            if ROOT_JOBS in opened:
                if digests is None:
                    self._root_jobs.pop(int(uid), None)
                else:
                    # A second approval adds to the first: what is still open there stays open.
                    waiting = {digest: entry for digest, entry in (self._root_jobs.get(int(uid)) or {}).items()
                               if self._open(entry, uid)}
                    self._root_jobs[int(uid)] = {**waiting, **dict.fromkeys(digests, entries[ROOT_JOBS])}
        return opened

    def narrow_approvals(self, uid, keep):
        """Closes what KEEP ({scope: expiry}) does not name and never lengthens the rest."""
        uid = int(uid)
        with self._approvals_lock:
            self._session_elevation[uid] = {
                scope: (min(entry[0], keep[scope]), *entry[1:])
                for scope, entry in (self._session_elevation.get(uid) or {}).items() if scope in keep}
            if ROOT_JOBS not in keep:
                self._root_jobs.pop(uid, None)
            for key in [key for key in self._one_time_grants if key[0] == uid and key[1] not in keep]:
                del self._one_time_grants[key]

    def close_all_approvals(self):
        """Everybody's. After the clock was set: the session's copies end at a time of day."""
        with self._approvals_lock:
            self._session_elevation.clear()
            self._root_jobs.clear()
            self._one_time_grants.clear()

    # The decision ------------------------------------------------------------------------------

    def _polkit(self, sender, action, agent, granted=None, failed=None):
        """The agent detail is added only after root's own checks; anyone else may be asked. With
        GRANTED and FAILED nothing waits: the answer, or the person at the password question, comes later."""
        details = dbus.Dictionary({"appmage.session-agent": "true"} if agent else {}, signature="ss")
        request = (("system-bus-name", {"name": dbus.String(sender, variant_level=1)}),
                   action, details, dbus.UInt32(0 if agent else 1), "")

        def answer(*values):
            if polkit.is_yes(values[0] if len(values) == 1 else None, action):
                granted()
            else:
                failed(refused())

        def unanswered(problem):
            LOG.error("polkit gave no answer about %s: %s", action, problem)
            failed(refused())

        if granted is not None:
            self.authority.CheckAuthorization(*request, timeout=300, reply_handler=answer, error_handler=unanswered)
        elif not polkit.is_yes(self.authority.CheckAuthorization(*request, timeout=300 if not agent else 30), action):
            raise refused()

    def require(self, sender, rule):
        """Return only when SENDER may do what RULE describes."""
        on_main(lambda: self._require(sender, rule))

    def _require(self, sender, rule):
        question = self.question(sender, rule)
        if question is not None:
            self._polkit(sender, *question)

    def question(self, sender, rule):
        """Root's own checks. What is left to ask polkit: (action, is the session agent), or None."""
        if rule.access in (PUBLIC_READ, OWN_RESOURCE):
            return None
        if rule.human_only:
            agent_jobs.refuse_caller(self.bus, sender)  # never the Assistant's root job
        if rule.access in (SERVICE, GREETER):
            agent = self._check_service(sender, rule)
        elif rule.access == USER_FIRST:
            agent = rule.others != POLKIT
            if agent:
                self.require_session_agent(sender)
        elif rule.access in (ADMINISTRATOR, ONE_TIME):
            agent = self._check_administrator(sender, rule)
        elif rule.access == EVERYONE:
            if self.alone_at_screen(self.sender_uid(sender)):
                return None
            agent = self._check_administrator(sender, rule)
        else:
            raise refused("This request has no authorization rule.")
        return None if rule.action is None else (rule.action, agent)

    def _check_administrator(self, sender, rule):
        uid = self.sender_uid(sender)
        if not self.is_administrator(uid):
            LOG.warning("administrator action %s refused: uid %s is not an administrator", rule.action, uid)
            raise refused("Only an administrator of this computer can do this.")
        if rule.others == POLKIT and not self.is_session_agent(sender):
            # A root service, or an administrator's terminal: polkit asks for the password itself.
            return False
        self.require_session_agent(sender)
        if rule.access == ONE_TIME:
            if not self.consume_one_time_grant(uid, rule.scope):
                raise refused("Administrator approval for this action is required.")
        elif not self.session_elevation_active(uid, rule.scopes):
            raise refused()
        return True

    def _check_service(self, sender, rule):
        uid = self.sender_uid(sender)
        try:
            wanted = pwd.getpwnam("greeter" if rule.access == GREETER else rule.user).pw_uid
        except KeyError:
            wanted = None
        if uid != wanted and not (rule.access == SERVICE and uid == 0) \
                and not (rule.administrators and self.is_administrator(uid)):
            LOG.warning("service request refused for uid %s", uid)
            raise refused("Not allowed.")
        return False

    def method_rule(self, name, sender, arguments):
        rule = TABLE.get(name)
        if rule is None:
            raise refused("This request has no authorization rule.")
        return rule if rule.decide is None else rule.decide(self, sender, *arguments)

    def authorize_method(self, name, sender, arguments):
        self.require(sender, self.method_rule(name, sender, arguments))

    def answer_method(self, name, method, arguments, keywords, reply, error):
        """One request from the bus: check it, run it (in its lane when it has one), answer it."""
        sender = keywords.get("sender")
        own_answer = bool(method._dbus_async_callbacks)
        # A method without a result answers with none; one with several has them in a sequence.
        results = len(tuple(dbus.Signature(method._dbus_out_signature or "")))

        def answered(*values):
            """A request always ends: an answer that can't be sent (a value of another type) is a failure."""
            try:
                reply(*values)
            except Exception as problem:  # noqa: BLE001
                LOG.error("the answer of %s can't be sent: %s", name, problem)
                error(dbus.exceptions.DBusException("The answer could not be sent.", name="org.appmage.Root1.Error.OperationFailed"))

        def done(value):
            if results == 1:
                answered(value)
            else:
                answered(*(value or ()))

        def run():
            try:
                if own_answer:
                    method(self, *arguments, **keywords, reply=answered, error=error)
                elif name in LANES:
                    self.lanes.run(LANES[name], lambda: method(self, *arguments, **keywords), done, error,
                                   shared=name if name in SHARED else None)
                else:
                    done(method(self, *arguments, **keywords))
            except Exception as problem:  # noqa: BLE001 - every failure goes back to the caller
                error(problem)

        try:
            question = self.question(sender, self.method_rule(name, sender, arguments))
            if question is None:
                run()
            else:
                self._polkit(sender, *question, granted=run, failed=error)
        except Exception as problem:  # noqa: BLE001
            error(problem)


def enforce(cls):
    """Class decorator for the D-Bus facade: every exported method is checked before it runs and may be
    answered later."""
    for name, method in list(vars(cls).items()):
        if getattr(method, "_dbus_is_method", False):
            setattr(cls, name, _checked(name, method))
        elif getattr(method, "_dbus_is_signal", False):
            setattr(cls, name, _from_main(method))
    return cls


def _from_main(signal):
    """A signal goes out from the main loop, also when a method in its lane sends it."""
    @functools.wraps(signal)
    def emit(self, *arguments, **keywords):
        tell_main(lambda: signal(self, *arguments, **keywords))
    return emit


def _checked(name, method):
    @functools.wraps(method)  # keeps the _dbus_* attributes dbus-python reads
    def checked(self, *arguments, reply=None, error=None, **keywords):
        if reply is not None:
            self.answer_method(name, method, arguments, keywords, reply, error)
            return None
        # A direct call inside this process (the tests): checked and answered in place.
        self.authorize_method(name, keywords.get("sender"), arguments)
        return method(self, *arguments, **keywords)

    # dbus-python hands over the answer's callbacks, so no request has to be answered at once.
    checked._dbus_async_callbacks = ("reply", "error")
    checked.root1_checked = True
    return checked
