#!/usr/bin/env python3
"""Privileged AppMageOS mechanism and stable D-Bus facade.

The public API deliberately accepts only typed operations. Caller identity
comes from the system bus and authorization is delegated to polkit; no caller
supplied uid, role, shell command, or path is trusted.

Domain implementations live in ``appmage_dbus_server``. Keeping the D-Bus
decorators here preserves the exact ``org.appmage.Root1`` wire contract while
allowing each privileged domain to be maintained and tested independently.
"""
import json
import pathlib
import subprocess
import time

import dbus
import dbus.mainloop.glib
import dbus.service
from gi.repository import GLib
from appmage_dbus_server.machine_agent import (
    MachineAgentOperations,
    STATE as MACHINE_AGENT_STATE,
)
from appmage_dbus_server.jobs import JobOperations
from appmage_dbus_server.disks import DiskOperations
from appmage_dbus_server.cache_admin import CacheAdminOperations
from appmage_dbus_server.interactions import InteractionOperations
from appmage_dbus_server.firewall import FirewallOperations
from appmage_dbus_server.mesh import MeshOperations
from appmage_dbus_server.machines_network import MachinesNetworkOperations
from appmage_dbus_server.remote_login import RemoteLoginOperations
from appmage_dbus_server.sign_in_scale import SignInScaleOperations
from appmage_dbus_server import account_erase, agent_jobs
from appmage_dbus_server.agent_commands import AgentCommandOperations
from appmage_dbus_server.app_images import AppImageOperations
from appmage_dbus_server.ai_policy import AiPolicyOperations
from appmage_dbus_server.network import NetworkOperations
from appmage_dbus_server.platform import PlatformOperations
from appmage_dbus_server.remote_sessions import RemoteSessionOperations
from appmage_dbus_server.subsystems import SubsystemOperations
from appmage_dbus_server.android_box import AndroidBoxOperations
from appmage_dbus_server.system_control import SystemControlOperations
from appmage_dbus_server.system_config import SystemConfigurationOperations
from appmage_dbus_server.system_update import SystemUpdateOperations
from appmage_dbus_server.system_mode import SystemModeOperations
from appmage_dbus_server.download_manager import DownloadManagerOperations
from appmage_dbus_server.users import UserOperations
from appmage_dbus_server import owner_identity
from appmage_dbus_server.disk_protection import DiskProtection
from appmage_logging import StructuredLogger, route_std_logging
from appmage_storage_server.accounts import AccountOperations
from appmage_storage_server.drives import DriveOperations
from appmage_storage_server.sync import SyncOperations
from appmage_storage_server.home_sync import HomeSyncOperations
from appmage_storage_server.scheduler import StorageScheduler
from appmage_storage_server.backup import BackupOperations
from appmage_security_server.security import SecurityOperations

# There is exactly one place that resolves "what is the portal URL" —
# OSSupernet.getPortalUrl() in Node (Settings-configurable override > image
# build env > built-in default). This daemon is a separate process/language
# that can't call into it directly, so Install()/Update() take the resolved
# URL as a parameter from their caller (SubsystemService.resolveUpdateUrl(),
# which itself just calls OSSupernet.getPortalUrl()) instead of maintaining
# any independent resolution of its own. A second, independently-maintained
# default here previously drifted from the real one — hardcoded to the
# QEMU-dev-only gateway address for every build profile, silently wrong on
# any real machine or the production server.
BUS_NAME = "org.appmage.Root1"
OBJECT_PATH = "/org/appmage/Root1"
INTERFACE = "org.appmage.Root1"
HELPER = "/usr/lib/appmage/appmage-subsystemctl"
ACTIONS = {"start", "stop", "unfreeze"}
SESSION_AGENT_EXE = pathlib.Path("/usr/bin/appmage-session-agent")
# Scopes the session agent may arm a one-time approval for (authorize_one_time), and how far ahead.
ONE_TIME_SCOPES = {"disk.recovery-key"}
ONE_TIME_GRANT_MAX_MS = 2 * 60 * 1000
LOG = StructuredLogger("appmage-dbus-server")


class RootService(dbus.service.Object):
    def __init__(self, bus):
        self.bus = bus
        self.log = LOG
        # Per-UID session elevation window (epoch ms), mirrored from the
        # per-user session agent's own grant. auth.enforce_authorization()
        # consults this so REQUIRE_ELEVATION operations still need a recent
        # administrator authentication even though the session-agent polkit
        # rule trusts the agent's process identity unconditionally.
        # Each entry is (expiry, homed UUID of the account it was given to).
        self._session_elevation = {}
        # One-time approvals {(uid, scope): expiry epoch ms}, armed by the session agent right before
        # one specific action and consumed by it (authorize_one_time). Separate from the window
        # above: the administrator window (incl. the Assistant's agent.run-privileged) never
        # opens these actions.
        self._one_time_grants = {}
        self.authority = dbus.Interface(
            bus.get_object(
                "org.freedesktop.PolicyKit1", "/org/freedesktop/PolicyKit1/Authority"
            ),
            "org.freedesktop.PolicyKit1.Authority",
        )
        self.subsystems = SubsystemOperations(self)
        self.android_box = AndroidBoxOperations(self)
        self.system_control = SystemControlOperations(self)
        self.system_config = SystemConfigurationOperations(self)
        self.download_manager = DownloadManagerOperations(self)
        self.system_update = SystemUpdateOperations(self)
        self.system_mode = SystemModeOperations(self)
        self.machine_agent = MachineAgentOperations(self)
        self.jobs = JobOperations(self)
        self.disks = DiskOperations(self)
        self.cache_admin = CacheAdminOperations(self)
        self.interactions = InteractionOperations(self)
        self.firewall = FirewallOperations(self)
        self.mesh = MeshOperations(self)
        self.machines_network = MachinesNetworkOperations(self)
        self.remote_login = RemoteLoginOperations(self)
        self.sign_in_scale = SignInScaleOperations(self)
        self.agent_commands = AgentCommandOperations(self)
        self.app_images = AppImageOperations(self)
        self.network = NetworkOperations(self)
        self.storage_accounts = AccountOperations(self)
        self.storage_drives = DriveOperations(self)
        self.storage_sync = SyncOperations(self)
        self.home_sync = HomeSyncOperations(self)
        self.storage_backup = BackupOperations(self)
        self.security = SecurityOperations(self)
        self.platform = PlatformOperations(self)
        self.storage_scheduler = StorageScheduler(self)
        self.remote_sessions = RemoteSessionOperations(self)
        self.users = UserOperations(self)
        # disk-encryption-and-home-storage.md: the encrypted var, its recovery key, re-seal.
        self.disk_protection = DiskProtection(self, users=self.users)
        # Bind records of accounts that already have a UUID before
        # any request is served, so owners are never refused their own records.
        try:
            from appmage_dbus_server.account_identity_upgrade import AccountIdentityUpgrade, homed_uuid
            AccountIdentityUpgrade().after_homed(homed_uuid)
        except Exception as error:
            LOG.event("error", "accounts.identity.start-check-failed", "Account identity check at start failed.", error=type(error).__name__)
        super().__init__(dbus.service.BusName(BUS_NAME, bus), OBJECT_PATH)
        GLib.idle_add(self.storage_drives.reconcile_all)
        # An account change that a crash or a power cut left open, and data still to be erased.
        self._settling = False
        GLib.idle_add(self.settle_accounts)
        # appmage-meshd.service follows the administrator's choice, else the account join.
        GLib.idle_add(self.mesh.reconcile_at_start)
        GLib.idle_add(self.app_images.recover_at_start)
        # The first connectivity probe, off the D-Bus thread.
        GLib.idle_add(self.platform.start_connectivity)
        # Cheap periodic ticks -- both no-op unless there is actual work
        # (an in-flight update transaction / a live->installed transition).
        GLib.timeout_add_seconds(5, self.system_update.pump)
        GLib.timeout_add_seconds(10, self.system_mode.poll_transition)

    def authorize(self, sender, action, session_agent=False):
        details = {}
        if session_agent:
            self.require_session_agent(sender)
            details["appmage.session-agent"] = "true"
        subject = ("system-bus-name", {"name": dbus.String(sender, variant_level=1)})
        authorized, _challenge, _details = self.authority.CheckAuthorization(
            subject,
            action,
            details,
            dbus.UInt32(0 if session_agent else 1),
            "",
            timeout=300,
        )
        if not authorized:
            raise dbus.exceptions.DBusException(
                "Administrator authentication is required.",
                name="org.appmage.Root1.Error.NotAuthorized",
            )

    def authorize_admin(self, sender, action):
        """An administrator-gated machine change.

        The desktop's user-session-server is a system-manager service outside
        any logind session, so a direct polkit check from it has no session and
        no authentication agent: auth_admin* can never prompt and always fails.
        The working path is the documented elevation chain: the desktop's own
        administrator prompt (OSElevationService, PAM) grants the per-user
        session agent a short window, the agent calls here, and Root1 requires
        BOTH the agent detail (35-appmage-session-agent.rules) AND that UID's
        mirrored elevation window. Any other caller (root, a real polkit agent)
        gets an ordinary interactive polkit check for the same action.
        """
        if self.is_session_agent(sender):
            self.authorize(sender, action, session_agent=True)
            if not self.session_elevation_active(self.sender_uid(sender)):
                raise dbus.exceptions.DBusException(
                    "Administrator authentication is required.",
                    name="org.appmage.Root1.Error.NotAuthorized",
                )
            return
        self.authorize(sender, action)

    def authorize_one_time(self, sender, action, scope):
        """An action that needs its own fresh approval, used once (this computer's recovery key and
        automatic unlock, disk-encryption-and-home-storage.md §5.8 "never _keep").

        From the session agent: the agent's polkit detail AND an unexpired one-time grant for
        SCOPE armed for this UID (SessionOneTimeGrantNotify), consumed here whatever the outcome;
        the administrator window is not enough. Any other caller gets an interactive polkit check.
        """
        if self.is_session_agent(sender):
            if not self.consume_one_time_grant(self.sender_uid(sender), scope):
                raise dbus.exceptions.DBusException(
                    "Administrator approval for this action is required.",
                    name="org.appmage.Root1.Error.NotAuthorized",
                )
            self.authorize(sender, action, session_agent=True)
            return
        self.authorize(sender, action)

    def consume_one_time_grant(self, uid, scope):
        try:
            expires_at, account = self._one_time_grants.pop((int(uid), str(scope)), (0, None))
            return expires_at > time.time() * 1000 and owner_identity.resolve(uid) == account
        except (TypeError, ValueError, owner_identity.IdentityUnavailable):
            return False

    def is_session_agent(self, sender):
        return self.session_agent_identity_error(sender) is None

    def sender_uid(self, sender):
        return int(self.bus.get_unix_user(sender))

    def sender_pid(self, sender):
        daemon = dbus.Interface(
            self.bus.get_object("org.freedesktop.DBus", "/org/freedesktop/DBus"),
            "org.freedesktop.DBus",
        )
        return int(daemon.GetConnectionUnixProcessID(sender))

    def session_agent_identity_error(self, sender):
        """None when the caller is the trusted per-user session agent, else why not."""
        try:
            pid = self.sender_pid(sender)
            executable = pathlib.Path(f"/proc/{pid}/exe").resolve(strict=True)
            cgroup = pathlib.Path(f"/proc/{pid}/cgroup").read_text()
            if (
                executable != SESSION_AGENT_EXE
                or "appmage-session-agent.service" not in cgroup
            ):
                return "unexpected process identity"
        except Exception as error:
            return str(error) or type(error).__name__
        return None

    def require_session_agent(self, sender):
        error = self.session_agent_identity_error(sender)
        if error is not None:
            LOG.warning("Rejected untrusted session-agent caller %s: %s", sender, error)
            raise dbus.exceptions.DBusException(
                "The request did not originate from the trusted desktop session agent.",
                name="org.appmage.Root1.Error.NotAuthorized",
            )

    def session_elevation_active(self, uid):
        try:
            expires_at, account = self._session_elevation.get(int(uid), (0, None))
            # The approval was for this account, not for whoever has the UID next.
            return expires_at > time.time() * 1000 and owner_identity.resolve(uid) == account
        except (TypeError, ValueError, owner_identity.IdentityUnavailable):
            return False

    @staticmethod
    def run_helper(*args, timeout=1800):
        completed = subprocess.run(
            [HELPER, *args],
            text=True,
            capture_output=True,
            timeout=timeout,
            check=False,
        )
        if completed.returncode != 0:
            raise dbus.exceptions.DBusException(
                completed.stderr.strip()
                or completed.stdout.strip()
                or f"exit {completed.returncode}",
                name="org.appmage.Root1.Error.OperationFailed",
            )
        return completed.stdout.strip()

    @staticmethod
    def run_command(args, timeout=300):
        completed = subprocess.run(
            args, text=True, capture_output=True, timeout=timeout, check=False
        )
        if completed.returncode != 0:
            raise dbus.exceptions.DBusException(
                completed.stderr.strip()
                or completed.stdout.strip()
                or f"exit {completed.returncode}",
                name="org.appmage.Root1.Error.OperationFailed",
            )
        return completed.stdout.strip()

    @dbus.service.method(
        INTERFACE, in_signature="", out_signature="s", sender_keyword="sender"
    )
    def JobList(self, sender=None):
        return self.jobs.list(sender)

    @dbus.service.method(
        INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender"
    )
    def JobGet(self, job_id, sender=None):
        return self.jobs.get(job_id, sender)

    @dbus.service.method(
        INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender"
    )
    def JobCancel(self, job_id, sender=None):
        return self.jobs.cancel(job_id, sender)

    @dbus.service.signal(INTERFACE, signature="s")
    def JobChanged(self, job_id):
        """Notify clients that an opaque durable job record changed."""
        pass

    @dbus.service.method(INTERFACE, in_signature="", out_signature="s")
    def PlatformGetState(self):
        return self.platform.get()

    @dbus.service.method(INTERFACE, in_signature="", out_signature="s")
    def PlatformRefresh(self):
        # An explicit refresh also re-checks the internet (at most every 10 s).
        self.platform.recheck_connectivity()
        return json.dumps(self.platform.refresh())

    @dbus.service.signal(INTERFACE, signature="s")
    def PlatformStateChanged(self, payload):
        pass

    @dbus.service.method(INTERFACE, in_signature="", out_signature="s")
    def DiskInventoryGet(self):
        return self.disks.get()

    @dbus.service.method(INTERFACE, in_signature="", out_signature="s")
    def DiskInventoryRefresh(self):
        return json.dumps(self.disks.refresh(), separators=(",", ":"))

    # Every account's cache size, and an idle account's cache cleared (cache_admin.py).
    @dbus.service.method(INTERFACE, in_signature="", out_signature="s")
    def CacheAccounts(self):
        return self.cache_admin.accounts()

    @dbus.service.method(INTERFACE, in_signature="u", out_signature="s", sender_keyword="sender")
    def CacheClear(self, uid, sender=None):
        return self.cache_admin.clear(int(uid), sender)

    @dbus.service.method(INTERFACE,in_signature="ssu",out_signature="s",sender_keyword="sender")
    def DiskRemovable(self,action,device_id,generation,sender=None):return self.disks.removable(action,device_id,int(generation),sender)

    @dbus.service.method(INTERFACE,in_signature="s",out_signature="s",sender_keyword="sender")
    def DiskFormat(self,payload,sender=None):return self.disks.format(payload,sender)

    @dbus.service.method(INTERFACE,in_signature="s",out_signature="s",sender_keyword="sender")
    def DiskBtrfs(self,payload,sender=None):return self.disks.btrfs(payload,sender)

    @dbus.service.method(INTERFACE,in_signature="",out_signature="s",sender_keyword="sender")
    def InteractionList(self,sender=None):return self.interactions.list(sender)

    @dbus.service.method(INTERFACE,in_signature="s",out_signature="s",sender_keyword="sender")
    def InteractionGet(self,identifier,sender=None):return self.interactions.get(identifier,sender)

    @dbus.service.method(INTERFACE,in_signature="sus",out_signature="s",sender_keyword="sender")
    def InteractionRespond(self,identifier,generation,action,sender=None):return self.interactions.respond(identifier,int(generation),action,sender)

    @dbus.service.signal(INTERFACE,signature="s")
    def InteractionChanged(self,payload):pass

    @dbus.service.method(INTERFACE,in_signature="",out_signature="s",sender_keyword="sender")
    def SecurityEventList(self,sender=None):return self.security.list(sender)

    @dbus.service.method(INTERFACE,in_signature="s",out_signature="s",sender_keyword="sender")
    def SecurityEventGet(self,identifier,sender=None):return self.security.get(identifier,sender)

    @dbus.service.method(INTERFACE,in_signature="s",out_signature="s",sender_keyword="sender")
    def SecurityEventDelete(self,identifier,sender=None):return self.security.delete(identifier,sender)

    @dbus.service.method(INTERFACE,in_signature="s",out_signature="s",sender_keyword="sender")
    def SecurityEventRelease(self,identifier,sender=None):return self.security.release(identifier,sender)

    @dbus.service.method(INTERFACE,in_signature="",out_signature="s",sender_keyword="sender")
    def SecurityConfigGet(self,sender=None):return self.security.config_get(sender)

    @dbus.service.method(INTERFACE,in_signature="s",out_signature="s",sender_keyword="sender")
    def SecurityConfigSet(self,payload_json,sender=None):return self.security.config_set(payload_json,sender)

    @dbus.service.method(INTERFACE,in_signature="s",out_signature="s",sender_keyword="sender")
    def SecurityScanRestore(self,restore_id,sender=None):return self.security.scan_restore(restore_id,sender)

    @dbus.service.method(INTERFACE,in_signature="",out_signature="s",sender_keyword="sender")
    def SecuritySignaturesRefresh(self,sender=None):return self.security.signatures_refresh(sender)

    @dbus.service.method(INTERFACE, in_signature="", out_signature="s", sender_keyword="sender")
    def StorageAccountList(self, sender=None):
        return self.storage_accounts.list(sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def StorageAccountGet(self, account_id, sender=None):
        return self.storage_accounts.get(account_id, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def StorageAccountAdd(self, payload_json, sender=None):
        return self.storage_accounts.add(payload_json, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def StorageAccountImportStaged(self, import_id, sender=None):
        return self.storage_accounts.import_staged(import_id, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def StorageAccountValidate(self, account_id, sender=None):
        return self.storage_accounts.validate(account_id, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def StorageAccountRevoke(self, account_id, sender=None):
        return self.storage_accounts.revoke(account_id, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def StorageAccountSyncState(self, payload_json, sender=None):
        return self.storage_accounts.sync_state(payload_json, sender)

    @dbus.service.method(INTERFACE, in_signature="t", out_signature="s", sender_keyword="sender")
    def SessionElevationNotify(self, expires_at, sender=None):
        self.require_session_agent(sender)
        uid = self.sender_uid(sender)
        self._session_elevation[uid] = (int(expires_at), owner_identity.resolve(uid))
        return json.dumps({"ok": True})

    @dbus.service.method(INTERFACE, in_signature="st", out_signature="s", sender_keyword="sender")
    def SessionOneTimeGrantNotify(self, scope, expires_at, sender=None):
        """The session agent arms one approval for SCOPE (see authorize_one_time). Only known
        scopes, and at most ONE_TIME_GRANT_MAX_MS ahead."""
        self.require_session_agent(sender)
        now = time.time() * 1000
        if scope not in ONE_TIME_SCOPES or not now < int(expires_at) <= now + ONE_TIME_GRANT_MAX_MS:
            raise dbus.exceptions.DBusException(
                "Invalid one-time approval.", name="org.appmage.Root1.Error.InvalidArgument"
            )
        uid = self.sender_uid(sender)
        self._one_time_grants[(uid, scope)] = (int(expires_at), owner_identity.resolve(uid))
        return json.dumps({"ok": True})

    @dbus.service.method(INTERFACE, in_signature="", out_signature="s", sender_keyword="sender")
    def StorageDriveList(self, sender=None):
        return self.storage_drives.list(sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def StorageDriveGet(self, drive_id, sender=None):
        return self.storage_drives.get(drive_id, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def StorageDriveRefresh(self, drive_id, sender=None):
        return self.storage_drives.refresh(drive_id, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def StorageDriveCreate(self, payload_json, sender=None):
        return self.storage_drives.create(payload_json, sender)

    @dbus.service.method(INTERFACE, in_signature="sb", out_signature="s", sender_keyword="sender")
    def StorageDriveSetEnabled(self, drive_id, enabled, sender=None):
        return self.storage_drives.set_enabled(drive_id, bool(enabled), sender)

    @dbus.service.method(INTERFACE, in_signature="ss", out_signature="s", sender_keyword="sender")
    def StorageDriveSetAssignments(self, drive_id, payload_json, sender=None):
        return self.storage_drives.set_assignments(drive_id, payload_json, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def StorageDriveRemove(self, drive_id, sender=None):
        return self.storage_drives.remove(drive_id, sender)

    @dbus.service.method(INTERFACE, in_signature="", out_signature="s", sender_keyword="sender")
    def SyncPolicyList(self, sender=None): return self.storage_sync.list(sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def SyncPolicyGet(self, policy_id, sender=None): return self.storage_sync.get(policy_id, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def SyncPolicyCreate(self, payload_json, sender=None): return self.storage_sync.create(payload_json, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def SyncPolicyCreateBatch(self, payload_json, sender=None): return self.storage_sync.create_batch(payload_json,sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def SyncPolicyInitialize(self, policy_id, sender=None): return self.storage_sync.initialize(policy_id, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def SyncPolicyRun(self, policy_id, sender=None): return self.storage_sync.run(policy_id, sender)

    @dbus.service.method(INTERFACE, in_signature="sb", out_signature="s", sender_keyword="sender")
    def SyncPolicySetEnabled(self, policy_id, enabled, sender=None): return self.storage_sync.set_enabled(policy_id, bool(enabled), sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def SyncPolicyRemove(self, policy_id, sender=None): return self.storage_sync.remove(policy_id, sender)

    @dbus.service.method(INTERFACE, in_signature="", out_signature="s", sender_keyword="sender")
    def HomeSyncList(self, sender=None): return self.home_sync.list(sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def HomeSyncGet(self, identifier, sender=None): return self.home_sync.get(identifier, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def HomeSyncCreate(self, payload_json, sender=None): return self.home_sync.create(payload_json, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def HomeSyncInitialize(self, identifier, sender=None): return self.home_sync.initialize(identifier, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def HomeSyncRun(self, identifier, sender=None): return self.home_sync.run(identifier, sender)

    @dbus.service.method(INTERFACE, in_signature="sb", out_signature="s", sender_keyword="sender")
    def HomeSyncSetEnabled(self, identifier, enabled, sender=None): return self.home_sync.set_enabled(identifier, bool(enabled), sender)

    @dbus.service.method(INTERFACE, in_signature="", out_signature="s", sender_keyword="sender")
    def BackupList(self, sender=None): return self.storage_backup.list(sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def BackupGet(self, identifier, sender=None): return self.storage_backup.get(identifier, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def BackupCreate(self, payload_json, sender=None): return self.storage_backup.create(payload_json, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def BackupInitialize(self, identifier, sender=None): return self.storage_backup.initialize(identifier, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def BackupRun(self, identifier, sender=None): return self.storage_backup.run(identifier, sender)

    @dbus.service.method(INTERFACE, in_signature="sb", out_signature="s", sender_keyword="sender")
    def BackupSetEnabled(self, identifier, enabled, sender=None): return self.storage_backup.set_enabled(identifier,bool(enabled),sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def BackupRemove(self, identifier, sender=None): return self.storage_backup.remove(identifier,sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def BackupRefreshSnapshots(self, identifier, sender=None): return self.storage_backup.refresh_snapshots(identifier, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def BackupMaintain(self, identifier, sender=None): return self.storage_backup.maintain(identifier, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def BackupCheck(self, identifier, sender=None): return self.storage_backup.check(identifier, sender)

    @dbus.service.method(INTERFACE, in_signature="ss", out_signature="s", sender_keyword="sender")
    def BackupAddRecoveryKey(self, identifier, payload_json, sender=None): return self.storage_backup.add_recovery_key(identifier, payload_json, sender)

    @dbus.service.method(INTERFACE, in_signature="ss", out_signature="s", sender_keyword="sender")
    def BackupRestoreStage(self, identifier, snapshot_id, sender=None): return self.storage_backup.restore(identifier, snapshot_id, sender)

    @dbus.service.method(INTERFACE, in_signature="ss", out_signature="s", sender_keyword="sender")
    def BackupRestoreRelease(self, restore_id, mode, sender=None): return self.storage_backup.release(restore_id, mode, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def BackupBrowseOpen(self, identifier, sender=None): return self.storage_backup.browse_open(identifier, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def BackupBrowseClose(self, identifier, sender=None): return self.storage_backup.browse_close(identifier, sender)

    @dbus.service.method(INTERFACE, in_signature="", out_signature="s", sender_keyword="sender")
    def FirewallGet(self, sender=None): return self.firewall.get(sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def FirewallConfigure(self, payload_json, sender=None): return self.firewall.configure(payload_json, sender)

    @dbus.service.method(INTERFACE, in_signature="", out_signature="s", sender_keyword="sender")
    def FirewallApply(self, sender=None): return self.firewall.apply(sender)

    # Mesh: typed inbound tuples from appmage-meshd only (appmage_dbus_server/mesh.py).
    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def FirewallSetMeshAcl(self, payload_json, sender=None): return self.mesh.set_acl(payload_json, sender)

    # Answered from a worker: meshd calls FirewallSetMeshAcl back while it handles these.
    @dbus.service.method(INTERFACE, in_signature="b", out_signature="s", sender_keyword="sender", async_callbacks=("reply", "error"))
    def MeshSetEnabled(self, enabled, sender=None, reply=None, error=None): self.mesh.set_enabled_async(enabled, sender, reply, error)

    @dbus.service.method(INTERFACE, in_signature="", out_signature="s", sender_keyword="sender", async_callbacks=("reply", "error"))
    def MeshLeave(self, sender=None, reply=None, error=None): self.mesh.leave_async(sender, reply, error)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def MachinesNetworkIsolate(self, payload_json, sender=None): return self.machines_network.isolate(payload_json, sender)

    @dbus.service.method(INTERFACE, in_signature="", out_signature="s", sender_keyword="sender")
    def RemoteLoginGet(self, sender=None): return self.remote_login.get(sender)

    @dbus.service.method(INTERFACE, in_signature="b", out_signature="s", sender_keyword="sender")
    def RemoteLoginSet(self, enabled, sender=None): return self.remote_login.set(enabled, sender)

    # The scale kept in Settings > Display, for the sign-in screen. No password: it only
    # changes how big that screen looks. The caller's agent, and an active desktop at this computer.
    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def SignInScaleSet(self, payload, sender=None): return self.sign_in_scale.set(payload, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender", async_callbacks=("reply", "error"))
    def AppImageContent(self, payload, sender=None, reply=None, error=None):
        self.app_images.content(payload, sender, reply)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="h", sender_keyword="sender")
    def OpenAppImageForUpdate(self, payload, sender=None):
        return self.app_images.update_source(payload, sender)

    # Installed app images (signed .appmage packages), read-only, nodev, nosuid at
    # /run/appmage/apps/<uid>/<id>@<slot>. Payload {id, slot, sha256}; the path comes from the
    # caller's UID, never the caller (appmage_dbus_server/app_images.py).
    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def MountAppImage(self, payload, sender=None): return self.app_images.mount(payload, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def UnmountAppImage(self, payload, sender=None): return self.app_images.unmount(payload, sender)

    @dbus.service.method(INTERFACE, in_signature="", out_signature="s", sender_keyword="sender")
    def AppImageList(self, sender=None): return self.app_images.list(sender)

    # The Assistant's root jobs run in its own terminal (argv or an
    # approved script, session agent + polkit org.appmage.agent.run-privileged,
    # hard exclusions, transient unit on the caller's pty). Starting returns at
    # once; the exit status is written for the waiting terminal job.
    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def RunAgentTerminal(self, payload, sender=None):
        return self.agent_commands.start(payload, sender)

    @dbus.service.method(INTERFACE, in_signature="ss", out_signature="s", sender_keyword="sender")
    def SignalAgentTerminal(self, job_id, signal, sender=None):
        return self.agent_commands.signal(job_id, signal, sender)

    @dbus.service.method(
        INTERFACE, in_signature="", out_signature="s", sender_keyword="sender"
    )
    def List(self, sender=None):
        return self.run_helper("list")

    @dbus.service.method(
        INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender"
    )
    def Status(self, subsystem, sender=None):
        return self.run_helper("status", self.subsystems.validate(subsystem))

    @dbus.service.method(
        INTERFACE, in_signature="ss", out_signature="s", sender_keyword="sender"
    )
    def Install(self, subsystem, update_url, sender=None):
        return self.subsystems.install(subsystem, update_url, sender)

    @dbus.service.method(
        INTERFACE, in_signature="ss", out_signature="s", sender_keyword="sender"
    )
    def Update(self, subsystem, update_url, sender=None):
        return self.subsystems.update(subsystem, update_url, sender)

    @dbus.service.method(
        INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender"
    )
    def Uninstall(self, subsystem, sender=None):
        return self.subsystems.uninstall(subsystem, sender)

    @dbus.service.method(
        INTERFACE, in_signature="sb", out_signature="s", sender_keyword="sender"
    )
    def SetEnabled(self, subsystem, enabled, sender=None):
        subsystem = self.subsystems.validate(subsystem)
        self.authorize(sender, "org.appmage.subsystem.enable", session_agent=True)
        return self.run_helper("enable" if enabled else "disable", subsystem)

    @dbus.service.method(
        INTERFACE, in_signature="ss", out_signature="s", sender_keyword="sender"
    )
    def Control(self, subsystem, action, sender=None):
        subsystem = self.subsystems.validate(subsystem)
        action = str(action)
        if action not in ACTIONS:
            raise dbus.exceptions.DBusException(
                "Unsupported runtime action.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        self.authorize(sender, "org.appmage.subsystem.control")
        return self.run_helper(action, subsystem, timeout=1800)

    @dbus.service.method(
        INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender"
    )
    def Reset(self, subsystem, sender=None):
        subsystem = self.subsystems.validate(subsystem)
        self.authorize(sender, "org.appmage.subsystem.reset", session_agent=True)
        return self.run_helper("reset", subsystem, timeout=1800)

    @dbus.service.method(
        INTERFACE, in_signature="ii", out_signature="s", sender_keyword="sender"
    )
    def KillProcess(self, pid, signal, sender=None):
        return self.system_control.kill_process(pid, signal, sender)

    @dbus.service.method(
        INTERFACE, in_signature="iis", out_signature="s", sender_keyword="sender"
    )
    def KillProcessVerified(self, pid, signal, expected_key, sender=None):
        return self.system_control.kill_process_verified(pid, signal, expected_key, sender)

    @dbus.service.method(
        INTERFACE, in_signature="sss", out_signature="s", sender_keyword="sender"
    )
    def AndroidBox(self, action, box_id, display, sender=None):
        return self.android_box.request(action, box_id, display, sender)

    # --- OS update (delta UpdateEngine). Existing method names kept
    # (spec §59); the thin systemd-sysupdate wrappers are replaced by the
    # delta UpdateEngine in appmage_dbus_server.system_update. ---
    @dbus.service.method(
        INTERFACE, in_signature="", out_signature="s", sender_keyword="sender"
    )
    def CheckForUpdate(self, sender=None):
        return self.system_update.check_for_update(sender)

    @dbus.service.method(
        INTERFACE, in_signature="", out_signature="s", sender_keyword="sender"
    )
    def UpdateStatus(self, sender=None):
        return self.system_update.update_status(sender)

    @dbus.service.method(
        INTERFACE, in_signature="", out_signature="s", sender_keyword="sender"
    )
    def ApplyPendingUpdate(self, sender=None):
        return self.system_update.apply_pending_update(sender)

    @dbus.service.method(INTERFACE, in_signature="", out_signature="s", sender_keyword="sender")
    def StartUpdate(self, sender=None):
        return self.system_update.start_update(sender)

    @dbus.service.method(INTERFACE, in_signature="", out_signature="s", sender_keyword="sender")
    def CancelUpdate(self, sender=None):
        return self.system_update.cancel_update(sender)

    @dbus.service.method(INTERFACE, in_signature="", out_signature="s", sender_keyword="sender")
    def GetUpdatePreferences(self, sender=None):
        return self.system_update.get_preferences(sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def SetUpdatePreferences(self, payload_json, sender=None):
        return self.system_update.set_preferences(payload_json, sender)

    @dbus.service.method(INTERFACE, in_signature="ss", out_signature="s", sender_keyword="sender")
    def SetAiDevicePolicy(self, name, payload_json, sender=None):
        """The Assistant's device-wide settings/permission policy (ai_policy.py): administrator only."""
        return AiPolicyOperations(self).set_policy(name, payload_json, sender)

    @dbus.service.method(INTERFACE, in_signature="", out_signature="s", sender_keyword="sender")
    def GetUpdateHistory(self, sender=None):
        return self.system_update.get_history(sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def SystemUpdateFinalizeResult(self, payload_json, sender=None):
        return self.system_update.finalize_result(payload_json, sender)

    @dbus.service.method(INTERFACE, in_signature="", out_signature="s", sender_keyword="sender")
    def SystemUpdateMarkBootResult(self, sender=None):
        return self.system_update.mark_boot_result(sender)

    @dbus.service.signal(INTERFACE, signature="s")
    def SystemUpdateStatusChanged(self, payload_json):
        pass

    @dbus.service.signal(INTERFACE, signature="s")
    def SystemUpdateReady(self, payload_json):
        pass

    @dbus.service.signal(INTERFACE, signature="s")
    def SystemUpdateFailed(self, payload_json):
        pass

    @dbus.service.signal(INTERFACE, signature="s")
    def SystemUpdateReverted(self, payload_json):
        pass

    # --- system mode (live vs installed) ---
    @dbus.service.method(INTERFACE, in_signature="", out_signature="s", sender_keyword="sender")
    def GetSystemMode(self, sender=None):
        return self.system_mode.get_mode(sender)

    @dbus.service.signal(INTERFACE, signature="s")
    def SystemModeChanged(self, payload_json):
        pass

    # --- DownloadManager (reusable transfer subsystem) ---
    @dbus.service.method(INTERFACE, in_signature="", out_signature="s", sender_keyword="sender")
    def DownloadProviders(self, sender=None):
        return self.download_manager.providers(sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def DownloadCreate(self, spec_json, sender=None):
        return self.download_manager.create(spec_json, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def DownloadGet(self, job_id, sender=None):
        return self.download_manager.get(job_id, sender)

    @dbus.service.method(INTERFACE, in_signature="", out_signature="s", sender_keyword="sender")
    def DownloadList(self, sender=None):
        return self.download_manager.list(sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def DownloadCancel(self, job_id, sender=None):
        return self.download_manager.cancel(job_id, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def DownloadPause(self, job_id, sender=None):
        return self.download_manager.pause(job_id, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def DownloadResume(self, job_id, sender=None):
        return self.download_manager.resume(job_id, sender)

    @dbus.service.method(
        INTERFACE, in_signature="ss", out_signature="s", sender_keyword="sender"
    )
    def RemoteAgentEnroll(self, config_json, token, sender=None):
        return self.machine_agent.enroll(config_json, token, sender)

    @dbus.service.method(
        INTERFACE, in_signature="ss", out_signature="s", sender_keyword="sender"
    )
    def RemoteAgentEnrollInstall(self, config_json, token, sender=None):
        """The installed system's first join, approved by its installation (machine_agent)."""
        return self.machine_agent.enroll_install(config_json, token, sender)

    @dbus.service.method(
        INTERFACE, in_signature="", out_signature="s", sender_keyword="sender"
    )
    def RemoteAgentMigrate(self, sender=None):
        return self.machine_agent.migrate(sender)

    @dbus.service.method(
        INTERFACE, in_signature="", out_signature="s", sender_keyword="sender"
    )
    def RemoteAgentClear(self, sender=None):
        return self.machine_agent.clear(sender)

    @dbus.service.method(
        INTERFACE, in_signature="", out_signature="s", sender_keyword="sender"
    )
    def MachineAccountAuthorize(self, sender=None):
        return self.machine_agent.authorize_account_change(sender)

    @dbus.service.method(
        INTERFACE, in_signature="", out_signature="s", sender_keyword="sender"
    )
    def MachineLostLock(self, sender=None):
        return self.machine_agent.lost_lock(sender)

    @dbus.service.method(
        INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender"
    )
    def RemoteSessionCreate(self, descriptor_json, sender=None):
        return self.remote_sessions.create(descriptor_json, sender)

    @dbus.service.method(
        INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender"
    )
    def RemoteSessionClose(self, session_id, sender=None):
        return self.remote_sessions.close(session_id, sender)

    @dbus.service.method(
        INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender"
    )
    def RemoteSessionReconnect(self, session_id, sender=None):
        return self.remote_sessions.reconnect(session_id, sender)

    @dbus.service.method(
        INTERFACE, in_signature="ss", out_signature="s", sender_keyword="sender"
    )
    def RemoteSessionResize(self, session_id, display_target_json, sender=None):
        return self.remote_sessions.resize(session_id, display_target_json, sender)

    @dbus.service.method(
        INTERFACE, in_signature="", out_signature="s", sender_keyword="sender"
    )
    def RemoteSessionList(self, sender=None):
        return self.remote_sessions.list(sender)

    @dbus.service.method(
        INTERFACE, in_signature="", out_signature="s", sender_keyword="sender"
    )
    def RemoteSessionSwitchConsoleUser(self, sender=None):
        return self.remote_sessions.switch_console_user(sender)

    @dbus.service.method(
        INTERFACE, in_signature="", out_signature="s", sender_keyword="sender"
    )
    def RemoteSessionLogoutConsoleUser(self, sender=None):
        return self.remote_sessions.logout_console_user(sender)

    @dbus.service.method(
        INTERFACE, in_signature="", out_signature="s", sender_keyword="sender"
    )
    def RemoteSessionLockConsoleUser(self, sender=None):
        return self.remote_sessions.lock_console_user(sender)

    @dbus.service.method(
        INTERFACE, in_signature="", out_signature="s", sender_keyword="sender"
    )
    def RemoteSessionReboot(self, sender=None):
        return self.remote_sessions.reboot(sender)

    @dbus.service.method(
        INTERFACE, in_signature="", out_signature="s", sender_keyword="sender"
    )
    def RemoteSessionPoweroff(self, sender=None):
        return self.remote_sessions.poweroff(sender)

    @dbus.service.method(INTERFACE, in_signature="sss", out_signature="s", sender_keyword="sender",
                         async_callbacks=("reply", "error"))
    def UserManage(self, action, username, payload_json, sender=None, reply=None, error=None):
        work = self.users.begin(action, username, payload_json, sender)

        def done(answer, value):
            GLib.idle_add(self.storage_drives.reconcile_all)
            if str(action) in self.users.SLOW:
                self.settle_accounts()
            answer(value)

        # Creating or removing an account waits on homed, units and disks.
        if str(action) in self.users.SLOW:
            self.mesh.run_detached(work, lambda value: done(reply, value), lambda value: done(error, value))
        else:
            done(reply, work())

    def settle_accounts(self):
        """Finish or undo open account changes off the main loop, and again every minute until
        nothing is left."""
        if self._settling:
            return False
        self._settling = True

        def over(settled):
            self._settling = False
            if not settled:
                GLib.timeout_add_seconds(60, self.settle_accounts)

        def failed(problem):
            LOG.event("error", "accounts.change.open", "An account change is not settled yet.",
                      error=type(problem).__name__)
            over(False)

        self.mesh.run_detached(self.users.recover_changes, over, failed)
        return False

    # What removed accounts left on this computer: only an administrator sees it and may erase it
    # (user-home-persistence.md, "When an account is deleted").
    @dbus.service.method(INTERFACE, in_signature="", out_signature="s", sender_keyword="sender")
    def RemovedAccountsList(self, sender=None):
        if self.sender_uid(sender) != 0:
            self.require_session_agent(sender)
        administrator = self.users.is_administrator(self.sender_uid(sender))
        return json.dumps({"accounts": self.users.removed_accounts() if administrator else [],
                           "canErase": account_erase.ENABLED})

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender",
                         async_callbacks=("reply", "error"))
    def RemovedAccountErase(self, target, sender=None, reply=None, error=None):
        agent_jobs.refuse_caller(self.bus, sender)  # never the Assistant's root job
        self.authorize_admin(sender, "org.appmage.user.manage")
        target = str(target)
        LOG.event("info", "accounts.data.erase", "Erasing the data of a removed account.",
                  actorUid=self.sender_uid(sender), target=target)
        self.mesh.run_detached(lambda: json.dumps(self.users.erase_removed(target)), reply, error)

    @dbus.service.method(
        INTERFACE, in_signature="ss", out_signature="s", sender_keyword="sender"
    )
    def UsersSetHomeLimit(self, username, payload_json, sender=None):
        return json.dumps(self.users.set_home_limit(username, payload_json, sender))

    # This computer's drive encryption (disk-encryption-and-home-storage.md §5.8, §7). Status is
    # not a secret and needs no polkit; the key methods are auth_admin and human-only upstream.
    @dbus.service.method(INTERFACE, in_signature="", out_signature="s")
    def DiskProtectionStatus(self):
        return self.disk_protection.status_json()

    @dbus.service.method(
        INTERFACE, in_signature="", out_signature="s", sender_keyword="sender"
    )
    def DiskRecoveryKeyShow(self, sender=None):
        return self.disk_protection.show(sender)

    @dbus.service.method(
        INTERFACE, in_signature="", out_signature="s", sender_keyword="sender"
    )
    def DiskRecoveryKeyRotate(self, sender=None):
        return self.disk_protection.rotate(sender)

    @dbus.service.method(
        INTERFACE, in_signature="", out_signature="s", sender_keyword="sender"
    )
    def DiskTpmReseal(self, sender=None):
        return self.disk_protection.reseal(sender)

    # The login screen's "Forgot password?" for an administrator (spec §12 Q5): proven by this
    # computer's recovery key, allowed only to the greeter's UID; no polkit (the login screen has
    # no other credential).
    @dbus.service.method(
        INTERFACE, in_signature="ss", out_signature="s", sender_keyword="sender"
    )
    def DiskRecoveryPasswordReset(self, username, payload_json, sender=None):
        return self.disk_protection.reset_password(username, payload_json, sender)

    @dbus.service.method(
        INTERFACE, in_signature="ss", out_signature="s", sender_keyword="sender"
    )
    def GroupManage(self, action, group, sender=None):
        return self.users.manage_group(action, group, sender)

    @dbus.service.method(
        INTERFACE, in_signature="ss", out_signature="s", sender_keyword="sender"
    )
    def NetworkConfigure(self, interface, config_json, sender=None):
        return self.network.configure(interface, config_json, sender)

    @dbus.service.method(
        INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender"
    )
    def ConfigureAutologin(self, config_json, sender=None):
        return self.system_config.configure_autologin(config_json, sender)

    @dbus.service.method(
        INTERFACE, in_signature="", out_signature="s", sender_keyword="sender"
    )
    def GetPortalUrl(self, sender=None):
        return self.system_config.get_portal_url(sender)

    @dbus.service.method(
        INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender"
    )
    def SetPortalUrl(self, url, sender=None):
        return self.system_config.set_portal_url(url, sender)


def main():
    # Module loggers (users, account storage, ...) at info level, so audit lines
    # such as a successful recovery-key reset are recorded, not dropped.
    route_std_logging("appmage-dbus-server")
    dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
    RootService(dbus.SystemBus())
    if (MACHINE_AGENT_STATE / "agent-token").is_file():
        subprocess.run(
            ["systemctl", "start", "appmage-machine-agent.service"],
            check=False,
            timeout=30,
        )
    # Android starts only through the device lease requested by Machines.
    GLib.MainLoop().run()


if __name__ == "__main__":
    main()
