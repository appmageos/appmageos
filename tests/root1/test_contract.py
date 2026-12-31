"""Public Root1 contract tests.

These tests deliberately inspect the service source rather than a live system
bus: they run on the host without granting tests root or touching a real
polkit/systemd installation.  The list is a compatibility lock for callers
such as appmage-rootctl and appmage-session-agent.
"""

from __future__ import annotations

import ast
import importlib.util
import pathlib
import unittest
from unittest import mock


ROOT = pathlib.Path(__file__).resolve().parents[2]
SOURCE = ROOT / "mkosi.extra/usr/lib/appmage/appmage-dbus-server.py"
MODULE_ROOT = ROOT / "mkosi.extra/usr/lib/appmage/appmage_dbus_server"
EXPECTED_METHODS = {
    "List": "",
    "Status": "s",
    "Install": "s",
    "Update": "s",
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
    "MachineRemoved": "",
    "RemoteSessionCreate": "s",
    "RemoteSessionClose": "s",
    "RemoteSessionReconnect": "s",
    "RemoteSessionResize": "ss",
    "RemoteSessionList": "",
    "RemoteSessionsHere": "",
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
    "SessionElevationAuthenticate": "hs",
    "SessionElevationRevoke": "s",
    "StorageDriveList": "",
    "StorageDriveGet": "s",
    "StorageDriveRefresh": "s",
    "StorageDriveUploads": "ss",
    "StorageDriveCreate": "s",
    "StorageDriveSetEnabled": "sb",
    "StorageDriveSetAssignments": "ss",
    "StorageDriveRemove": "s",
    "StorageDriveRemoveAnyway": "s",
    "StorageUploadsWaiting": "s",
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
    "RemovableMedia": "ss",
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
    "OwnImageRecord": "s",
    "OwnImageForget": "s",
    "RemoteLoginGet": "",
    "RemoteLoginSet": "b",
    "PrinterDiscover": "",
    "PrinterManage": "s",
    "SignInScaleSet": "s",
    "LoginScreenSet": "s",
    "LoginScreenPictureSet": "h",
    "SignInPhotoSet": "h",
    "SignInPhotoRemove": "s",
    "MonitorBrightness": "s",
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
    "SetClock": "x",
    "SetAutomaticTime": "b",
    "SetPowerMode": "s",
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
    "SharedAssetAdd": "s",
    "SharedModelAdd": "s",
    "SharedModelRemove": "s",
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
        self.assertIn("org.appmage.Root1.Error.NotAuthorized", self.all_source)
        self.assertIn("org.appmage.Root1.Error.InvalidArgument", self.source)
        self.assertIn("org.appmage.Root1.Error.OperationFailed", self.source)

    def test_read_only_watchers_initialize_the_glib_dbus_loop(self):
        rootctl=(ROOT/"mkosi.extra/usr/lib/appmage/appmage-rootctl").read_text()
        self.assertIn('command in {"platform-watch","interaction-watch","job-watch"}',rootctl)
        self.assertIn('api.connect_to_signal("JobChanged",changed)',rootctl)

    def test_privileged_operations_keep_the_trusted_session_agent_gate(self):
        self.assertIn("@authorization.enforce\nclass RootService(authorization.RootAuthorization, dbus.service.Object):", self.source)
        table = (MODULE_ROOT / "authorization.py").read_text()
        self.assertIn("def require_session_agent", table)
        self.assertIn("appmage.session-agent", table)
        self.assertIn('SESSION_AGENT_EXE = "/usr/bin/appmage-session-agent"', table)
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
            "never an address from a caller",
            "leaves the working one in place",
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
        self.assertIn("allow_autologin(username)", source)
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


def load_check():
    spec = importlib.util.spec_from_file_location("check_root1_authorization", ROOT / "scripts/check-root1-authorization.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class AuthorizationTableTests(unittest.TestCase):
    """scripts/check-root1-authorization.py on the real files, and on copies with one thing wrong."""

    @classmethod
    def setUpClass(cls):
        cls.check = load_check()
        cls.authorization = cls.check.load_table()
        cls.facade = SOURCE.read_text()

    def one(self, problems, text):
        self.assertEqual(1, len(problems), problems)
        self.assertIn(text, problems[0])

    def table(self, **changes):
        table = {**self.authorization.TABLE, **changes}
        return mock.patch.object(self.authorization, "TABLE", {name: rule for name, rule in table.items() if rule})

    def facade_check(self, facade=None):
        return self.check.check_table(facade or self.facade, self.authorization)

    def test_the_repository_passes(self):
        self.assertEqual([], self.check.check_repository())

    def test_the_build_sync_and_test_run_call_it(self):
        for script in ("sync-all.sh", "build-os.sh", "test-all.sh"):
            self.assertIn("scripts/check-source-rules.sh", (ROOT / "scripts" / script).read_text())
        self.assertRegex((ROOT / "scripts/check-source-rules.sh").read_text(), r"(?m)^check-root1-authorization\.py ")
        self.assertIn("unittest discover -s tests/root1", (ROOT / "scripts/test-all.sh").read_text())

    def test_a_method_without_a_class_or_a_class_without_a_method_fails(self):
        with self.table(DiskFormat=None):
            self.one(self.facade_check(), "DiskFormat: no class")
        with self.table(Forgotten=self.authorization.USER_ADMIN):
            self.one(self.facade_check(), "Forgotten: in the authorization table")
        self.one(self.check.check_table_source('TABLE = {"A": 1, **{n: 2 for n in ("B", "A")}}'), "A: twice")

    def test_a_facade_without_the_check_in_front_fails(self):
        self.one(self.facade_check(self.facade.replace("@authorization.enforce\n", "")), "without @authorization.enforce")

    def test_an_incomplete_class_fails(self):
        rules = self.authorization
        for rule, text in ((rules.Rule(rules.PUBLIC_READ), "needs a reason"), (rules.user_first("org.appmage.disk.manage"), "needs a reason"),
                           (rules.everyone("org.appmage.disk.manage"), "approvals (scopes)"),
                           (rules.administrator("org.appmage.disk.manage"), "approvals (scopes)"),
                           (rules.one_time("org.appmage.disk.manage", None), "needs its scope")):
            with self.table(DiskFormat=rule):
                self.one(self.facade_check(), text)

    def test_a_password_that_polkit_would_not_ask_for_fails(self):
        policy = '<action id="org.appmage.disk.manage"><defaults><allow_any>{}</allow_any></defaults></action>'
        rules = self.authorization
        for rule in (rules.administrator("org.appmage.disk.manage", "disk.manage", others=rules.POLKIT),
                     rules.everyone("org.appmage.disk.manage", "disk.manage", others=rules.POLKIT),
                     rules.service("root", "org.appmage.disk.manage", administrators=True)):
            with mock.patch.object(rules, "TABLE", {"DiskFormat": rule}):
                self.one(self.check.check_defaults(policy.format("yes"), rules), "without a password")
                self.assertEqual([], self.check.check_defaults(policy.format("auth_admin"), rules))

    def test_a_method_that_changes_the_computer_for_everybody_is_never_user_first(self):
        facade = ("class R(authorization.RootAuthorization):\n"
                  " def __init__(self): self.work = Work(self)\n"
                  " @dbus.service.method('i')\n def SignInScaleSet(self, i, sender=None): return self.work.set(i, sender)\n")
        module = "class Work:\n def set(self, i, sender): return self.end()\n def end(self): {}\n"
        reach = lambda body, to_move=frozenset(): self.check.check_reach(facade, {"m": module.format(body)}, self.authorization, set(to_move))
        for body in ('self.service.run_command(["systemctl", "reboot"], timeout=3)', "self.service.run_helper('stop', 'x')"):
            self.one(reach(body), "SignInScaleSet: user-first")
            self.assertEqual([], reach(body, {"SignInScaleSet"}))
            with self.table(SignInScaleSet=self.authorization.everyone("org.appmage.system.update.policy", "settings.system")):
                self.assertEqual([], reach(body))
        self.assertEqual([], reach('self.service.run_command(["systemctl", "start", "one-of-mine.service"])'))
        self.assertEqual([], reach("self.service.run_helper('status', i)"))
        self.one(reach("self.service.run_helper(i)"), "SignInScaleSet: user-first")
        self.one(reach("0", {"SignInScaleSet"}), "no longer needs it")

    def test_a_polkit_action_no_method_uses_fails(self):
        self.one(self.check.check_polkit('action.id === "org.appmage.unused.action"', self.authorization), "org.appmage.unused.action")

    def test_a_second_decision_point_fails(self):
        self.one(self.check.check_module("m.py", "def f(s):\n s.authority.CheckAuthorization(1)"), "asks polkit itself")
        self.one(self.check.check_module("m.py", "def f(s):\n s.authorize(1, session_agent=True)"), "session_agent=True")

    def test_a_method_that_waits_on_the_main_loop_fails(self):
        facade = ("@authorization.enforce\nclass R(authorization.RootAuthorization):\n"
                  " def __init__(self): self.things = Things(self)\n"
                  " @dbus.service.method('i'{})\n def NewThing(self, i, sender=None): return self.things.make(i)\n")
        module = {"m.py": "from . import tool\nclass Things:\n def make(self, i): return self.deeper(i)\n def deeper(self, i): return tool.fetch(i)\n",
                  "tool.py": "def fetch(i): return subprocess.run([i], timeout=60)\n"}
        rules = self.authorization

        def found(lanes=None, brief=None, extra="", modules=module):
            with mock.patch.multiple(rules, LANES=lanes or {}, BRIEF=brief or {}, SHARED=set()):
                return self.check.check_lanes(facade.format(extra), modules, rules, unit_text=lambda _name: self.unit)
        self.unit = "Type=exec"
        self.one(found(), "NewThing: waits for a program or the network (tool.fetch)")
        self.assertEqual([], found(lanes={"NewThing": "things"}))
        brief = lambda body: found(brief={"NewThing": "says at once"}, modules={**module, "tool.py": f"def fetch(i): {body}\n"})
        for body, problem in (("subprocess.run([i], timeout=5)", "a program other than systemctl"),
                              ("time.sleep(1)", "a program other than systemctl"),
                              ("self.service.run_command(['systemctl', 'list-units'], timeout=5)", "a program other than systemctl"),
                              ("self.service.run_command(['systemctl', 'list-units', i], timeout=5)", "systemctl list-units waits"),
                              ("self.service.run_command(['systemctl', 'start', i], timeout=5)", "not in QUICK_UNITS"),
                              ("self.service.run_command(['systemctl', 'kill', i])", "without timeout=15"),
                              ("self.service.run_command(['systemctl', 'kill', i], timeout=60)", "without timeout=15")):
            self.one(brief(body), problem)
        start = "self.service.run_command(['systemctl', 'start', self.unit(record)], timeout=15)"
        for body in (start, "self.service.run_command(['systemctl', 'kill', i], timeout=15)",
                     "self.service.run_command(['systemctl', 'start', '--no-block', i], timeout=15)"):
            self.assertEqual([], brief(body))
        for self.unit in ("Type=oneshot", "After=network-online.target\nType=exec"):
            self.one(brief(start), "can take long")
        self.unit = "Type=exec"
        self.one(brief("i"), "waits for nothing")
        self.assertEqual([], found(modules={**module, "tool.py": "def fetch(i): threading.Thread(target=lambda: subprocess.run([i])).start()\n"}))
        self.assertEqual([], found(extra=", async_callbacks=('reply', 'error')"))
        self.assertEqual([], found(modules={**module, "tool.py": "def fetch(i): return i\n"}))
        self.one(found(brief={"NewThing": ""}, modules={**module, "tool.py": f"def fetch(i): {start}\n"}), "without a reason")
        self.one(found(lanes={"NewThing": "things", "Gone": "things"}), "Gone: in LANES")
        with mock.patch.dict(rules.LANES):
            del rules.LANES["Control"]
            self.one(self.check.check_repository(), "Control: waits for a program")

    def test_the_session_agent_and_root1_agree_on_what_is_the_persons(self):
        source = ('fn is_user_first_operation(a: A) -> bool {{\n    matches!(a, {} "download-cancel")\n}}\nfn call_root(a: A) {{\n'
                  '        "job-cancel" if x(id) => {{\n            proxy.method_call(ROOT_IFACE, "JobCancel", (id,))\n        }}\n'
                  '        "download-cancel" => proxy.method_call(ROOT_IFACE, "DownloadCancel", (id,)),\n'
                  '        "disk-format" => proxy.method_call(ROOT_IFACE, "DiskFormat", (id,)),\n}}\n')
        facade = '@m(I, out_signature="s", sender_keyword="sender")\ndef {}(self): pass\n'
        facade = "".join(facade.format(name) for name in ("JobCancel", "DownloadCancel", "DiskFormat"))
        found = lambda more, exceptions=(): self.check.check_agent_verbs(source.format(more), facade, self.authorization, exceptions)
        self.assertEqual([], found('"job-cancel" |'))
        facade, right = facade.replace('"s"', '"ss"', 1), facade
        self.one(found('"job-cancel" |'), "JobCancel: answers 'ss'")
        facade = right
        for name in ("DiskFormat", "LoginScreenSet"):  # an administrator's already, and one the agent doesn't call here
            self.one(found('"job-cancel" |', (name,)), f"THEN_AN_ADMINISTRATOR has {name}")
        self.one(found(""), "job-cancel: the session agent wants the administrator window")
        self.one(found('"job-cancel" | "disk-format" |'), "disk-format: the session agent needs no administrator window")

    def test_a_storage_tool_says_whose_rights_it_has(self):
        for call, problem in (("_run(command, stop)", "without as_uid"), ("_restic(args, env, stop, as_uid=0)", "without reason"),
                              ("_run(command, stop, as_uid=uid)", "without place")):
            self.assertIn(problem, " ".join(self.check.check_tools("m.py", call)))
        for call in ("_run(command, stop, as_uid=0, reason=why)", "_run(command, stop, as_uid=uid, place=place)"):
            self.assertEqual([], self.check.check_tools("m.py", call))

    def test_a_polkit_action_open_to_everyone_needs_its_reason(self):
        policy = '<action id="org.appmage.new.thing"><defaults><allow_any>{}</allow_any><allow_inactive>no</allow_inactive></defaults></action>'
        with mock.patch.object(self.authorization, "OPEN_ACTIONS", {}):
            self.one(self.check.check_open_actions([policy.format("yes")], self.authorization), "org.appmage.new.thing: polkit lets anyone")
            self.assertEqual([], self.check.check_open_actions([policy.format("no")], self.authorization))
        with mock.patch.object(self.authorization, "OPEN_ACTIONS", {"org.appmage.new.thing": "read only"}):
            self.assertEqual([], self.check.check_open_actions([policy.format("yes")], self.authorization))
            self.one(self.check.check_open_actions([policy.format("no")], self.authorization), "its policy asks")

    def test_reading_the_caller_without_checking_it_fails(self):
        self.one(self.check.check_module("m.py", "def f(s):\n subject = Subject(1)\n return subject.uid"), "never checks it")
        self.assertEqual([], self.check.check_module("m.py", "def f(s):\n subject = Subject(1)\n authorize(subject, 'read', r)"))

    def test_a_store_that_takes_an_identifier_fails(self):
        for body, text in (("def create(self, data, backup_id=None): pass", "argument backup_id"),
                           ("def create(self, data):\n  x = data.get('accountId')", "reads accountId"),
                           ("def create(self, **fields):\n  return {'eventId': new(), **fields}", "replaces it")):
            self.one(self.check.check_module("m.py", f"class AStore:\n {body}"), text)

    def test_an_own_resource_method_that_never_compares_the_owner_fails(self):
        facade = ("@authorization.enforce\nclass R(authorization.RootAuthorization):\n"
                  " def __init__(self): self.jobs = Jobs(self)\n"
                  " @dbus.service.method('i')\n def JobGet(self, i, sender=None): return self.jobs.get(i, sender)\n")
        module = "class Jobs:\n def get(self, i, sender): return self.read(i, sender)\n def read(self, i, sender): {}\n"
        self.one(self.check.check_owned(facade, {"m": module.format("return i")}, self.authorization), "JobGet: own-resource")
        self.assertEqual([], self.check.check_owned(facade, {"m": module.format("return owner_identity.owns(i, 1)")}, self.authorization))
        ask = "self.service.require(sender, authorization.{})"
        self.one(self.check.check_owned(facade, {"m": module.format(ask.format("JOB_CANCEL"))}, self.authorization), "JobGet: own-resource")
        self.assertEqual([], self.check.check_owned(facade, {"m": module.format(ask.format("STORAGE_ADMIN"))}, self.authorization))


if __name__ == "__main__":
    unittest.main()
