#!/usr/bin/env python3
"""Privileged AppMageOS mechanism and stable D-Bus facade.

The public API deliberately accepts only typed operations. Caller identity
comes from the system bus and every method is checked against one table
(``appmage_dbus_server/authorization.py``) before it runs; no caller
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
from appmage_dbus_server.monitor_brightness import MonitorBrightnessOperations
from appmage_dbus_server.machines_network import MachinesNetworkOperations
from appmage_dbus_server.own_images import OwnImageOperations
from appmage_dbus_server import polkit
from appmage_dbus_server.printers import PrinterOperations
from appmage_dbus_server.remote_login import RemoteLoginOperations
from appmage_dbus_server.clock import ClockOperations
from appmage_dbus_server.power_mode import PowerModeOperations
from appmage_dbus_server.sign_in_scale import SignInScaleOperations
from appmage_dbus_server.removable_media import RemovableMediaOperations
from appmage_dbus_server.removable_media_end import DisksLeftOpen
from appmage_dbus_server.login_screen import LoginScreenOperations
from appmage_dbus_server.sign_in_photos import SignInPhotoOperations
from appmage_dbus_server import account_erase, owner_identity
from appmage_dbus_server.agent_commands import AgentCommandOperations
from appmage_dbus_server.app_images import AppImageOperations
from appmage_dbus_server.ai_policy import AiPolicyOperations
from appmage_dbus_server.network import NetworkOperations
from appmage_dbus_server.platform import PlatformOperations
from appmage_dbus_server.remote_sessions import RemoteSessionOperations
from appmage_dbus_server import extension_use
from appmage_dbus_server.subsystems import SubsystemOperations
from appmage_dbus_server.android_box import AndroidBoxOperations
from appmage_dbus_server.system_control import SystemControlOperations
from appmage_dbus_server.system_config import SystemConfigurationOperations
from appmage_dbus_server.system_update import SystemUpdateOperations
from appmage_dbus_server.system_mode import SystemModeOperations
from appmage_dbus_server.download_manager import DownloadManagerOperations, TIDY_EVERY
from appmage_dbus_server.users import UserOperations
from appmage_dbus_server import authorization
from appmage_dbus_server.elevation import ElevationOperations
from appmage_dbus_server.disk_protection import DiskProtection
from appmage_logging import StructuredLogger, route_std_logging
from appmage_storage_server.accounts import AccountOperations
from appmage_storage_server.drives import DriveOperations
from appmage_storage_server.sync import SyncOperations
from appmage_storage_server.home_sync import HomeSyncOperations
from appmage_storage_server.scheduler import StorageScheduler
from appmage_storage_server.backup import BackupOperations
from appmage_storage_server.shared_store import SharedStoreOperations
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
LOG = StructuredLogger("appmage-dbus-server")


# Every method below has an entry in authorization.TABLE, checked before its code runs.
@authorization.enforce
class RootService(authorization.RootAuthorization, dbus.service.Object):
    def __init__(self, bus):
        self.bus = bus
        self.log = LOG
        self.start_authorization()
        self.elevation = ElevationOperations(self)
        self.authority = polkit.authority(bus)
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
        self.own_images = OwnImageOperations(self)
        self.remote_login = RemoteLoginOperations(self)
        self.printers = PrinterOperations(self)
        self.clock = ClockOperations(self)
        self.power_mode = PowerModeOperations(self)
        self.sign_in_scale = SignInScaleOperations(self)
        self.removable_media = RemovableMediaOperations(self)
        DisksLeftOpen(self.removable_media).watch(bus)
        self.login_screen = LoginScreenOperations(self)
        self.sign_in_photos = SignInPhotoOperations(self)
        self.monitor_brightness = MonitorBrightnessOperations(self)
        self.agent_commands = AgentCommandOperations(self)
        self.app_images = AppImageOperations(self)
        self.network = NetworkOperations(self)
        self.storage_accounts = AccountOperations(self)
        self.storage_drives = DriveOperations(self)
        self.storage_sync = SyncOperations(self)
        self.home_sync = HomeSyncOperations(self)
        self.storage_backup = BackupOperations(self)
        self.shared_store = SharedStoreOperations(self)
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
        left_over = self.jobs.left_over()  # before anything can start a job
        self.reconcile_drives()
        self.lanes.run("jobs", lambda: self.jobs.settle(left_over), lambda _value: None, self._background_failed)
        self.lanes.run("storage", owner_identity.forget_damaged, lambda _value: None, self._background_failed)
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
        GLib.timeout_add_seconds(5, self.pump_update)
        GLib.timeout_add_seconds(10, self.system_mode.poll_transition)
        # Downloaded files that were put in their place, or never fetched.
        GLib.timeout_add_seconds(TIDY_EVERY, self.download_manager.tidy_soon)
        GLib.idle_add(lambda: self.download_manager.tidy_soon() and False)

    def reconcile_drives(self):
        """Bring the drives that should be on back, in their lane."""
        self.lanes.run("storage", self.storage_drives.reconcile_all, lambda _value: None, self._background_failed)

    def pump_update(self):
        """Move a running update on, in its lane, unless a request is there already."""
        if not self.lanes.busy("updates"):
            self.lanes.run("updates", self.system_update.pump, lambda _value: None, self._background_failed)
        return True

    @staticmethod
    def _background_failed(problem):
        LOG.event("error", "root1.background.failed", "Background work failed.", error=type(problem).__name__)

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
                name="org.appmage.Root1.Error." + extension_use.REASONS.get(completed.returncode, "OperationFailed"),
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
    @dbus.service.method(INTERFACE, in_signature="", out_signature="s", sender_keyword="sender")
    def CacheAccounts(self, sender=None):
        return self.cache_admin.accounts(sender)

    @dbus.service.method(INTERFACE, in_signature="u", out_signature="s", sender_keyword="sender")
    def CacheClear(self, uid, sender=None):
        return self.cache_admin.clear(int(uid), sender)

    # USB sticks, cards and external disks: open, close, eject. Writing out the last data takes as long as the stick needs.
    @dbus.service.method(INTERFACE, in_signature="ss", out_signature="s", sender_keyword="sender", async_callbacks=("reply", "error"))
    def RemovableMedia(self, action, volume, sender=None, reply=None, error=None):
        self.mesh.run_detached(self.removable_media.begin(action, volume, sender), reply, error)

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

    # The password comes on a pipe; PAM answers from a worker (elevation.py).
    @dbus.service.method(INTERFACE, in_signature="hs", out_signature="s", sender_keyword="sender",
                         async_callbacks=("reply", "error"))
    def SessionElevationAuthenticate(self, password, request, sender=None, reply=None, error=None):
        self.mesh.run_detached(self.elevation.begin(password, request, sender), reply, error)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def SessionElevationRevoke(self, keep, sender=None):
        return self.elevation.revoke(keep, sender)

    @dbus.service.method(INTERFACE, in_signature="", out_signature="s", sender_keyword="sender")
    def StorageDriveList(self, sender=None):
        return self.storage_drives.list(sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def StorageDriveGet(self, drive_id, sender=None):
        return self.storage_drives.get(drive_id, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def StorageDriveRefresh(self, drive_id, sender=None):
        return self.storage_drives.refresh(drive_id, sender)

    @dbus.service.method(INTERFACE, in_signature="ss", out_signature="s", sender_keyword="sender", async_callbacks=("reply", "error"))
    def StorageDriveUploads(self, drive_id, items_json, sender=None, reply=None, error=None):
        try: work = self.storage_drives.uploads(drive_id, items_json, sender)
        except Exception as failure: return error(failure)  # noqa: BLE001 - every failure goes back to the caller
        self.mesh.run_detached(work, reply, error)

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

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def StorageDriveRemoveAnyway(self, drive_id, sender=None):
        return self.storage_drives.remove(drive_id, sender, anyway=True)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender", async_callbacks=("reply", "error"))
    def StorageUploadsWaiting(self, query_json, sender=None, reply=None, error=None):
        try: work = self.storage_drives.waiting(query_json, sender)
        except Exception as failure: return error(failure)  # noqa: BLE001 - every failure goes back to the caller
        self.mesh.run_detached(work, reply, error)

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

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def OwnImageRecord(self, version, sender=None): return self.own_images.record(version, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def OwnImageForget(self, fingerprint, sender=None): return self.own_images.forget(fingerprint, sender)

    @dbus.service.method(INTERFACE, in_signature="", out_signature="s", sender_keyword="sender")
    def RemoteLoginGet(self, sender=None): return self.remote_login.get(sender)

    @dbus.service.method(INTERFACE, in_signature="b", out_signature="s", sender_keyword="sender")
    def RemoteLoginSet(self, enabled, sender=None): return self.remote_login.set(enabled, sender)

    @dbus.service.method(INTERFACE, in_signature="", out_signature="s", sender_keyword="sender")
    def PrinterDiscover(self, sender=None): return self.printers.discover(sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def PrinterManage(self, payload, sender=None): return self.printers.manage(payload, sender)

    # The scale kept in Settings > Display, for the sign-in screen. No password: it only
    # changes how big that screen looks. The caller's agent, and an active desktop at this computer.
    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def SignInScaleSet(self, payload, sender=None): return self.sign_in_scale.set(payload, sender)

    # The login screen's settings and background, and its picture as a sealed memory file. An
    # administrator's; light or dark alone also a person's at this computer (login_screen.py).
    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def LoginScreenSet(self, payload, sender=None): return self.login_screen.set(payload, sender)

    @dbus.service.method(INTERFACE, in_signature="h", out_signature="s", sender_keyword="sender")
    def LoginScreenPictureSet(self, picture, sender=None): return self.login_screen.set_picture(picture, sender)

    # The photo beside a name on the sign-in screen: the caller's own, also a sealed memory file. An
    # administrator may take somebody else's away (sign_in_photos.py).
    @dbus.service.method(INTERFACE, in_signature="h", out_signature="s", sender_keyword="sender")
    def SignInPhotoSet(self, picture, sender=None): return self.sign_in_photos.set(picture, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def SignInPhotoRemove(self, whose, sender=None): return self.sign_in_photos.remove(whose, sender)

    # Brightness of an external monitor, read or set, in its own lane (monitor_brightness.py). No password, as for the
    # laptop's own screen. The caller's agent, and an active desktop at this computer.
    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def MonitorBrightness(self, payload, sender=None): return self.monitor_brightness.run(payload, sender)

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
        INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender"
    )
    def Install(self, subsystem, sender=None):
        return self.subsystems.install(subsystem, sender)

    @dbus.service.method(
        INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender"
    )
    def Update(self, subsystem, sender=None):
        return self.subsystems.update(subsystem, sender)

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
        return self.run_helper(action, subsystem, timeout=1800)

    @dbus.service.method(
        INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender"
    )
    def Reset(self, subsystem, sender=None):
        subsystem = self.subsystems.validate(subsystem)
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

    @dbus.service.method(INTERFACE, in_signature="x", out_signature="s", sender_keyword="sender")
    def SetClock(self, milliseconds, sender=None):
        """This computer's clock, by hand (clock.py): administrator only, refused while automatic time is on."""
        return self.clock.set(milliseconds, sender)

    @dbus.service.method(INTERFACE, in_signature="b", out_signature="s", sender_keyword="sender")
    def SetAutomaticTime(self, enabled, sender=None):
        """Automatic network time on or off (clock.py): administrator only, like the time itself."""
        return self.clock.set_automatic(enabled, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def SetPowerMode(self, mode, sender=None):
        """Performance, balanced or power saver (power_mode.py): the person at this computer's own screen."""
        return self.power_mode.set(mode, sender)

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

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def SharedAssetAdd(self, payload, sender=None):
        return self.shared_store.add_asset(payload, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def SharedModelAdd(self, payload, sender=None):
        return self.shared_store.add_model(payload, sender)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def SharedModelRemove(self, model, sender=None):
        return self.shared_store.remove_model(model, sender)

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
        INTERFACE, in_signature="", out_signature="s", sender_keyword="sender"
    )
    def MachineRemoved(self, sender=None):
        return self.machine_agent.removed(sender)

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
    def RemoteSessionsHere(self, sender=None):
        return self.remote_sessions.here(sender)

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
            try:
                self.reconcile_drives()
                if str(action) in self.users.SLOW:
                    self.settle_accounts()
            except Exception as problem:  # noqa: BLE001 - what was asked for is done; the timers try the rest again
                LOG.error("after %s of an account: %s", action, problem)
            answer(value)

        # Every change waits for the one before it, and for homed; a removal for units and disks too.
        self.mesh.run_detached(work, lambda value: done(reply, value), lambda value: done(error, value))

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
        administrator = self.is_administrator(self.sender_uid(sender))
        return json.dumps({"accounts": self.users.removed_accounts() if administrator else [],
                           "canErase": account_erase.ENABLED})

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender",
                         async_callbacks=("reply", "error"))
    def RemovedAccountErase(self, target, sender=None, reply=None, error=None):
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
