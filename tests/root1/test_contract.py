"""Public Root1 contract tests.

These tests deliberately inspect the service source rather than a live system
bus: they run on the host without granting tests root or touching a real
polkit/systemd installation.  The list is a compatibility lock for callers
such as appmage-rootctl and appmage-session-agent.
"""

from __future__ import annotations

import ast
import pathlib
import unittest


ROOT = pathlib.Path(__file__).resolve().parents[2]
SOURCE = ROOT / "mkosi.extra/usr/lib/appmage/appmage-dbus-server.py"
MODULE_ROOT = ROOT / "mkosi.extra/usr/lib/appmage/appmage_dbus_server"
EXPECTED_METHODS = {
    "List": "",
    "Status": "s",
    "Install": "ss",
    "Update": "ss",
    "Uninstall": "s",
    "SetEnabled": "sb",
    "Control": "ss",
    "Reset": "s",
    "KillProcess": "ii",
    "KillProcessVerified": "iis",
    "AndroidBox": "sss",
    "RemoteAgentEnroll": "ss",
    "RemoteAgentEnrollInstall": "ss",
    "RemoteAgentMigrate": "",
    "RemoteAgentClear": "",
    "MachineAccountAuthorize": "",
    "MachineLostLock": "",
    "RemoteSessionCreate": "s",
    "RemoteSessionClose": "s",
    "RemoteSessionReconnect": "s",
    "RemoteSessionResize": "ss",
    "RemoteSessionList": "",
    "UserManage": "sss",
    # Data of removed accounts (user-home-persistence.md, "When an account is deleted").
    "RemovedAccountsList": "",
    "RemovedAccountErase": "s",
    # This computer's drive encryption and home folder limits (disk-encryption-and-home-storage.md §7).
    "UsersSetHomeLimit": "ss",
    "DiskProtectionStatus": "",
    "DiskRecoveryKeyShow": "",
    "DiskRecoveryKeyRotate": "",
    "DiskTpmReseal": "",
    "DiskRecoveryPasswordReset": "ss",
    "GroupManage": "ss",
    "NetworkConfigure": "ss",
    "ConfigureAutologin": "s",
    "JobList": "",
    "JobGet": "s",
    "JobCancel": "s",
    "PlatformGetState": "",
    "PlatformRefresh": "",
    "StorageAccountList": "",
    "StorageAccountGet": "s",
    "StorageAccountAdd": "s",
    "StorageAccountImportStaged": "s",
    "StorageAccountValidate": "s",
    "StorageAccountRevoke": "s",
    "StorageAccountSyncState": "s",
    "SessionElevationNotify": "t",
    # One approval for one action (this computer's recovery key; disk-encryption-and-home-storage.md §13).
    "SessionOneTimeGrantNotify": "st",
    "StorageDriveList": "",
    "StorageDriveGet": "s",
    "StorageDriveRefresh": "s",
    "StorageDriveCreate": "s",
    "StorageDriveSetEnabled": "sb",
    "StorageDriveSetAssignments": "ss",
    "StorageDriveRemove": "s",
    "SyncPolicyList": "",
    "SyncPolicyGet": "s",
    "SyncPolicyCreate": "s",
    "SyncPolicyCreateBatch": "s",
    "SyncPolicyInitialize": "s",
    "SyncPolicyRun": "s",
    "SyncPolicySetEnabled": "sb",
    "SyncPolicyRemove": "s",
    "HomeSyncList": "",
    "HomeSyncGet": "s",
    "HomeSyncCreate": "s",
    "HomeSyncInitialize": "s",
    "HomeSyncRun": "s",
    "HomeSyncSetEnabled": "sb",
    "BackupList": "",
    "BackupGet": "s",
    "BackupCreate": "s",
    "BackupInitialize": "s",
    "BackupRun": "s",
    "BackupSetEnabled": "sb",
    "BackupRemove": "s",
    "BackupRefreshSnapshots": "s",
    "BackupMaintain": "s",
    "BackupCheck": "s",
    "BackupAddRecoveryKey": "ss",
    "BackupRestoreStage": "ss",
    "BackupRestoreRelease": "ss",
    "BackupBrowseOpen": "s",
    "DiskInventoryGet": "",
    "DiskInventoryRefresh": "",
    "DiskRemovable": "ssu",
    "CacheAccounts": "",
    "CacheClear": "u",
    "DiskFormat": "s",
    "DiskBtrfs": "s",
    "InteractionList": "",
    "InteractionGet": "s",
    "InteractionRespond": "sus",
    "SecurityEventList": "",
    "SecurityEventGet": "s",
    "SecurityEventDelete": "s",
    "SecurityEventRelease": "s",
    "SecurityConfigGet": "",
    "SecurityConfigSet": "s",
    "SecurityScanRestore": "s",
    "SecuritySignaturesRefresh": "",
    "BackupBrowseClose": "s",
    "FirewallGet": "",
    "FirewallConfigure": "s",
    "FirewallApply": "",
    "FirewallSetMeshAcl": "s",
    "MeshSetEnabled": "b",
    "MeshLeave": "",
    "MachinesNetworkIsolate": "s",
    "RemoteLoginGet": "",
    "RemoteLoginSet": "b",
    "SignInScaleSet": "s",
    "OpenAppImageForUpdate": "s",
    "AppImageContent": "s",
    "MountAppImage": "s",
    "UnmountAppImage": "s",
    "AppImageList": "",
    "RunAgentTerminal": "s",
    "SignalAgentTerminal": "ss",
    "CheckForUpdate": "",
    "UpdateStatus": "",
    "ApplyPendingUpdate": "",
    "StartUpdate": "",
    "CancelUpdate": "",
    "GetUpdatePreferences": "",
    "SetUpdatePreferences": "s",
    "SetAiDevicePolicy": "ss",
    "GetUpdateHistory": "",
    "SystemUpdateFinalizeResult": "s",
    "SystemUpdateMarkBootResult": "",
    "GetSystemMode": "",
    "DownloadProviders": "",
    "DownloadCreate": "s",
    "DownloadGet": "s",
    "DownloadList": "",
    "DownloadCancel": "s",
    "DownloadPause": "s",
    "DownloadResume": "s",
    "RemoteSessionSwitchConsoleUser": "",
    "RemoteSessionLogoutConsoleUser": "",
    "RemoteSessionLockConsoleUser": "",
    "RemoteSessionReboot": "",
    "RemoteSessionPoweroff": "",
    "GetPortalUrl": "",
    "SetPortalUrl": "s",
}


class Root1ContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source = SOURCE.read_text()
        cls.all_source = (
            cls.source
            + "\n"
            + "\n".join(path.read_text() for path in sorted(MODULE_ROOT.glob("*.py")))
        )
        cls.tree = ast.parse(cls.source)

    def test_public_dbus_methods_and_signatures_are_stable(self):
        methods = {}
        for node in ast.walk(self.tree):
            if not isinstance(node, ast.FunctionDef):
                continue
            for decorator in node.decorator_list:
                if not isinstance(decorator, ast.Call):
                    continue
                signature = next(
                    (
                        keyword.value.value
                        for keyword in decorator.keywords
                        if keyword.arg == "in_signature"
                        and isinstance(keyword.value, ast.Constant)
                    ),
                    None,
                )
                if signature is not None:
                    methods[node.name] = signature
        self.assertEqual(EXPECTED_METHODS, methods)

    def test_root1_identity_and_error_namespace_are_stable(self):
        self.assertIn('BUS_NAME = "org.appmage.Root1"', self.source)
        self.assertIn('OBJECT_PATH = "/org/appmage/Root1"', self.source)
        self.assertIn('INTERFACE = "org.appmage.Root1"', self.source)
        self.assertIn("org.appmage.Root1.Error.NotAuthorized", self.source)
        self.assertIn("org.appmage.Root1.Error.InvalidArgument", self.source)
        self.assertIn("org.appmage.Root1.Error.OperationFailed", self.source)

    def test_read_only_watchers_initialize_the_glib_dbus_loop(self):
        rootctl=(ROOT/"mkosi.extra/usr/lib/appmage/appmage-rootctl").read_text()
        self.assertIn('command in {"platform-watch","interaction-watch","job-watch"}',rootctl)
        self.assertIn('api.connect_to_signal("JobChanged",changed)',rootctl)

    def test_privileged_operations_keep_the_trusted_session_agent_gate(self):
        self.assertIn("def require_session_agent", self.source)
        self.assertIn("appmage.session-agent", self.source)
        self.assertIn("SESSION_AGENT_EXE", self.source)
        rule=(ROOT/"mkosi.extra/usr/share/polkit-1/rules.d/35-appmage-session-agent.rules").read_text()
        self.assertIn('action.id === "org.appmage.storage.manage"',rule)
        self.assertIn('action.id === "org.appmage.jobs.cancel"',rule)
        self.assertIn('action.id === "org.appmage.disk.manage"',rule)

    def test_facade_routes_each_privileged_domain_to_a_module(self):
        for module, implementation in {
            "subsystems": "SubsystemOperations",
            "system_control": "SystemControlOperations",
            "machine_agent": "MachineAgentOperations",
            "remote_sessions": "RemoteSessionOperations",
            "users": "UserOperations",
            "network": "NetworkOperations",
            "system_config": "SystemConfigurationOperations",
            "jobs": "JobOperations",
            "platform": "PlatformOperations",
        }.items():
            self.assertIn(f"from appmage_dbus_server.{module} import", self.source)
            self.assertIn(f"{implementation}(self)", self.source)

    def test_security_and_availability_rationale_is_retained(self):
        normalized_source = " ".join(self.all_source.replace("#", "").split())
        for rationale in (
            "no caller supplied uid, role, shell command, or path is trusted",
            "reject anything that isn't a plain http(s) URL",
            "must not take a working subsystem offline",
        ):
            self.assertIn(rationale, normalized_source)

    def test_android_is_not_activated_by_system_startup(self):
        preset = (ROOT / "mkosi.extra/usr/lib/systemd/system-preset/20-appmage-runtime.preset").read_text()
        self.assertIn("disable waydroid-container.service", preset.splitlines())
        main = self.source.split("def main(", 1)[1]
        self.assertNotIn("waydroid-container.service", main)
        self.assertNotIn("appmage-android-bootstrap", main)

    def test_autologin_rejects_non_login_shells_not_a_numeric_uid_cutoff(self):
        # Identity handling moved to its owning module. Lock the actual guard,
        # not an obsolete explanatory sentence in the old monolithic facade.
        source = (MODULE_ROOT / "system_config.py").read_text()
        self.assertIn('pathlib.Path(user.pw_shell).name in {"nologin", "false"}', source)
        self.assertIn('"Autologin requires a regular login user."', source)
        self.assertNotIn("user.pw_uid <", source)

    def test_live_sync_uses_only_the_canonical_service(self):
        sync = (ROOT / "scripts/sync-all.sh").read_text()
        self.assertIn("systemctl is-active --quiet appmage-dbus-server.service", sync)
        self.assertNotIn("appmage-rootd", sync)

    def test_sync_ships_every_root_server_module(self):
        # db_export.py was added to the storage server but not to this allowlist, so a
        # synced dev machine had worker_handlers importing a missing module and every Root1 job
        # (storage, security, disk) failed at import. Each package module must be synced.
        sync = (ROOT / "scripts/sync-all.sh").read_text()
        missing = []
        for package in ("appmage_storage_server", "appmage_security_server", "appmage_disk_server", "appmage_dbus_server"):
            for module in sorted((ROOT / "mkosi.extra/usr/lib/appmage" / package).glob("*.py")):
                rel = module.relative_to(ROOT).as_posix()
                if f'"{rel}:/usr/lib/appmage/{package}/{module.name}"' not in sync:
                    missing.append(rel)
        self.assertEqual(missing, [])


if __name__ == "__main__":
    unittest.main()
