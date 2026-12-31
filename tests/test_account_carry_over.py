"""0.3: the live session's AppMage Account sign-in is
carried into the installed system's first person.

The installer daemon gets it on the plan's D-Bus argument (from installerctl's
stdin), keeps it in the in-memory plan only, hands it to appmage-userctl on
stdin, and userctl gives the target's homed a private skeleton on tmpfs that
holds it, so the file only ever exists inside the new encrypted home
(~/.config/appmage/pending/appmage-account.json, 0600, owned by the person:
homework copies a skeleton chowned to the user). It is never logged, never in
argv or env, never on an unencrypted partition or in the provisioning
directory, and only the user that handed it over may execute the plan.

The token below is synthetic: it only has the shape of a portal refresh token.
"""
import json
import os
import pathlib
import shutil
import stat
import tempfile
import unittest
from unittest import mock

from tests.test_install_time_home import (INSTALLER, INSTALLER_USERS, PASSWORD, PROFILE, ROOT, FakeTarget,
                                          InstallTimeHomeBase, all_bytes, _var_as_is)

TOKEN = "SYNTHETIC-refresh-token-0123456789abcdef"
ACCOUNT = {"email": "person@example.invalid", "name": "Test Person", "subscriptionId": "sub-1",
           "portalUrl": "https://portal.example.invalid", "refreshToken": TOKEN}
INSTALLERD = ROOT / "mkosi.extra/usr/lib/appmage/appmage-installerd.py"


def setUpModule():
    # Homed and the account are under test here, not mounts (see _var_as_is).
    patcher = mock.patch.object(INSTALLER, "var_in_host_namespace", _var_as_is)
    patcher.start()
    unittest.addModuleCleanup(patcher.stop)


def logged_text(log_mock):
    return " ".join(str(call) for call in log_mock.mock_calls)


class CarriedAccountParsing(unittest.TestCase):
    def profile(self, account):
        return json.dumps({**PROFILE, "password": PASSWORD, "appmageAccount": account})

    def test_the_token_is_kept_only_with_a_portal_and_the_right_shape(self):
        self.assertEqual(INSTALLER.carried_account(self.profile(ACCOUNT))["refreshToken"], TOKEN)
        self.assertNotIn("refreshToken", INSTALLER.carried_account(self.profile({**ACCOUNT, "portalUrl": ""})))
        self.assertNotIn("refreshToken", INSTALLER.carried_account(self.profile({**ACCOUNT, "refreshToken": "short"})))
        self.assertNotIn("refreshToken", INSTALLER.carried_account(self.profile({**ACCOUNT, "refreshToken": "a b" * 20})))

    def test_without_a_token_it_is_only_a_hint(self):
        hint = INSTALLER.carried_account(self.profile({"email": "person@example.invalid\n", "name": "Test"}))
        self.assertEqual(hint, {"email": "person@example.invalid", "name": "Test", "subscriptionId": "", "portalUrl": ""})

    def test_nothing_usable_is_dropped_without_raising(self):
        for raw in ("not json", json.dumps({"appmageAccount": "x"}), json.dumps({"appmageAccount": {}}), json.dumps([1])):
            self.assertIsNone(INSTALLER.carried_account(raw))

    def test_join_at_install_is_kept_only_with_a_token(self):
        # The installed system joins the account at its first start when the
        # live sign-in allowed "join the computer you install".
        self.assertIs(INSTALLER.carried_account(self.profile({**ACCOUNT, "joinAtInstall": True}))["joinAtInstall"], True)
        self.assertNotIn("joinAtInstall", INSTALLER.carried_account(self.profile({**ACCOUNT, "joinAtInstall": "yes"})))
        self.assertNotIn("joinAtInstall", INSTALLER.carried_account(self.profile({**ACCOUNT, "refreshToken": None, "joinAtInstall": True})))

    def test_the_first_join_approval_is_root_only_names_the_uid_and_holds_no_secret(self):
        var = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, var, ignore_errors=True)
        with mock.patch.object(INSTALLER.os, "chown"):
            self.assertTrue(INSTALLER.write_install_join_approval(var, {**ACCOUNT, "joinAtInstall": True}, 1000))
        path = var / INSTALLER.INSTALL_JOIN_APPROVAL_RELATIVE
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        data = json.loads(path.read_text())
        self.assertEqual(data["uid"], 1000)
        # Bound to the carried account and portal: Root1 refuses it for any other (machine_agent.install_join_matches).
        self.assertEqual(data["subscriptionId"], ACCOUNT["subscriptionId"])
        self.assertEqual(data["portalUrl"], ACCOUNT["portalUrl"].rstrip("/"))
        self.assertNotIn(TOKEN, path.read_text())
        # The runtime path Root1 reads is the same file on the installed system.
        agent = (ROOT / "mkosi.extra/usr/lib/appmage/appmage_dbus_server/machine_agent.py").read_text()
        self.assertIn(f'pathlib.Path("/var/{INSTALLER.INSTALL_JOIN_APPROVAL_RELATIVE}")', agent)
        # A carried sign-in without the consent (or none) leaves no approval behind.
        self.assertFalse(INSTALLER.write_install_join_approval(var, ACCOUNT, 1000))
        self.assertFalse(path.exists())

    def test_every_install_path_writes_the_approval_after_the_first_home(self):
        source = INSTALLERD.read_text()
        body = source.split("def provision_first_person(", 1)[1].split("\ndef ", 1)[0]
        self.assertIn("write_install_join_approval(var_mount, account, FIRST_UID)", body)

    def test_the_public_profile_never_holds_it(self):
        public, _password = INSTALLER.validated_profile(self.profile(ACCOUNT), require_password=True)
        self.assertNotIn("appmageAccount", public)
        self.assertNotIn(TOKEN, json.dumps(public))


class FakeBus:
    def __init__(self, users):
        self.users = users

    def get_unix_user(self, sender):
        if sender not in self.users:
            raise ValueError("unknown sender")
        return self.users[sender]


class PlanOwnership(unittest.TestCase):
    def service(self):
        service = object.__new__(INSTALLER.InstallerService)
        service.bus = FakeBus({":1.10": 959, ":1.11": 1001})
        return service

    def profile(self, account=ACCOUNT):
        return json.dumps({**PROFILE, "password": PASSWORD, "appmageAccount": account})

    def test_a_carried_token_is_bound_to_the_user_that_handed_it_over(self):
        service = self.service()
        plan = {"id": "p", **service.carried(self.profile(), ":1.10")}
        self.assertEqual(plan["_accountOwner"], 959)
        service.require_account_owner(plan, ":1.10")
        with self.assertRaises(Exception) as refused:
            service.require_account_owner(plan, ":1.11")
        self.assertIn("ACCOUNT_OWNER_MISMATCH", str(refused.exception))
        self.assertNotIn(TOKEN, str(refused.exception))
        with self.assertRaises(Exception):
            service.require_account_owner(plan, ":1.99")

    def test_an_unknown_caller_hands_over_no_token(self):
        fields = self.service().carried(self.profile(), ":1.99")
        self.assertNotIn("refreshToken", fields["_account"])
        self.assertNotIn("_accountOwner", fields)

    def test_a_hint_without_a_token_binds_nobody(self):
        service = self.service()
        fields = service.carried(self.profile({"email": "person@example.invalid"}), ":1.10")
        self.assertNotIn("_accountOwner", fields)
        service.require_account_owner(fields, ":1.11")
        self.assertEqual(service.carried(json.dumps(PROFILE), ":1.10"), {})

    def test_every_disk_plan_carries_it_privately_and_execute_checks_the_owner(self):
        source = INSTALLERD.read_text()
        self.assertEqual(source.count('"_recoveryKey": key, **key_private, **self.carried(profile_json, sender), **carry}'), 3)
        # A reinstall that keeps the account keeps its own sign-in; any other reinstall carries it.
        self.assertIn('"_recoveryKey": key, "_keptKey": kept_key, **key_private,\n                   **({} if kept else self.carried(profile_json, sender)), **carry}', source)
        for method in ("CreateErasePlan", "CreateCoexistPlan", "CreateManualPlan", "CreateReinstallPlan"):
            self.assertRegex(source, rf'sender_keyword="sender"\)\n    def {method}\(self, [^)]*sender=None\)')
        execute = source[source.index("def ExecutePlan"):]
        self.assertLess(execute.index("self.require_account_owner(plan, sender)"), execute.index("self.start_execution("))
        # The plan reply leaves out every private field (plan_reply gets the public plan only).
        self.assertNotIn('"_account"', source[source.index("def plan_reply"):source.index("def provision_first_person")])
        self.assertEqual(source.count('plan.get("_account"), plan.get("_carry"))'), 4)


class ReplanKeepsTheRecoveryKey(unittest.TestCase):
    """Changing what comes along (or the region) makes a new plan, but never a new
    recovery key the person may already have seen or saved. A new key only for a new target or
    user, and then the plan says so. The client names only the earlier plan; the key stays here."""

    def service(self):
        service = object.__new__(INSTALLER.InstallerService)
        service.bus = FakeBus({":1.10": 959, ":1.11": 1001})
        service.plans = {}
        return service

    def plan(self, service, target="d1", previous=None, sender=":1.10", username="meera", kept=False):
        profile = {"username": username}
        raw = json.dumps({**PROFILE, "username": username, **({"previousPlan": previous} if previous else {})})
        key, private, public = service.plan_key(raw, sender, target, profile, kept=kept)
        plan_id = f"plan-{len(service.plans) + 1}"
        service.plans[plan_id] = {"id": plan_id, "_recoveryKey": key, **private, **public}
        return plan_id, key, public

    def test_a_replan_of_the_same_target_and_user_keeps_the_key(self):
        service = self.service()
        first, key, public = self.plan(service)
        self.assertTrue(key)
        self.assertEqual(public, {"recoveryKeyChanged": False})
        second, again, public = self.plan(service, previous=first)
        self.assertEqual(again, key)
        self.assertEqual(public, {"recoveryKeyChanged": False})
        third, still, _ = self.plan(service, previous=second)
        self.assertEqual(still, key, "the lineage holds over several re-plans")

    def test_a_new_target_or_user_gets_a_new_key_and_says_so(self):
        service = self.service()
        first, key, _ = self.plan(service)
        _, other, public = self.plan(service, target="d2", previous=first)
        self.assertNotEqual(other, key)
        self.assertEqual(public, {"recoveryKeyChanged": True})
        _, renamed, public = self.plan(service, previous=first, username="ravi")
        self.assertNotEqual(renamed, key)
        self.assertEqual(public, {"recoveryKeyChanged": True})

    def test_another_caller_or_an_unknown_plan_never_gets_the_key(self):
        service = self.service()
        first, key, _ = self.plan(service)
        _, theirs, public = self.plan(service, previous=first, sender=":1.11")
        self.assertNotEqual(theirs, key)
        _, unknown_caller, _ = self.plan(service, previous=first, sender=":1.99")
        self.assertNotEqual(unknown_caller, key)
        _, fresh, public = self.plan(service, previous="no-such-plan")
        self.assertNotEqual(fresh, key)
        self.assertEqual(public, {"recoveryKeyChanged": True}, "a key was made before, and this is another one")

    def test_a_new_key_is_said_also_after_a_plan_that_had_none(self):
        service = self.service()
        first, key, _ = self.plan(service)
        none, _, _ = self.plan(service, target="d2", previous=first, kept=True)
        _, other, public = self.plan(service, target="d2", previous=none)
        self.assertNotEqual(other, key)
        self.assertEqual(public, {"recoveryKeyChanged": True})

    def run_plan(self, service, plan_id, success):
        """ExecutePlan's end: the plan leaves the list and runs. Returns what the daemon keeps while it runs."""
        plan = {**service.plans.pop(plan_id), "id": plan_id, "_password": PASSWORD, "_account": {"token": "t"}, "_keptKey": "typed", "expiresAt": 2**40}
        during = {}

        def run(_plan):
            during.update(service.plans)
            service.execution_state = {"running": False, "complete": True, "success": success}

        with mock.patch.object(INSTALLER, "clear_execution_progress"), mock.patch.object(INSTALLER, "take_install_inhibitor", return_value=None), \
                mock.patch.object(INSTALLER, "release_install_inhibitor"), \
                mock.patch.object(INSTALLER.threading, "Thread", side_effect=lambda target, daemon: mock.Mock(start=target)):
            service.start_execution(run, plan)
        return during

    def test_trying_again_after_a_failed_installation_keeps_the_key(self):
        service = self.service()
        first, key, _ = self.plan(service)
        self.run_plan(service, first, success=False)
        second, again, public = self.plan(service, previous=first)
        self.assertEqual(again, key, "the key the person saw or saved opens the drive")
        self.assertEqual(public, {"recoveryKeyChanged": False})
        # A second failure, with a plan that had no key in between.
        self.run_plan(service, second, success=False)
        off, _, _ = self.plan(service, previous=second, kept=True)
        self.run_plan(service, off, success=False)
        self.assertEqual(self.plan(service, previous=off)[1], key)
        # Another drive, user or caller still gets another key.
        for other in ({"target": "d2"}, {"username": "ravi"}, {"sender": ":1.11"}):
            _, new, public = self.plan(service, previous=second, **other)
            self.assertNotEqual(new, key)
            self.assertEqual(public, {"recoveryKeyChanged": True})

    def test_a_used_plan_keeps_its_key_only_and_only_until_an_installation_succeeds(self):
        service = self.service()
        first, key, _ = self.plan(service)
        during = self.run_plan(service, first, success=False)
        self.assertEqual(set(during[first]), {"expiresAt", "_recoveryKey", "_keyLineage", "_keyOwner"}, "no password, no account, no typed key")
        self.assertEqual(service.plans[first]["expiresAt"], 0, "it can't run or be saved from again")
        second, _, _ = self.plan(service, previous=first)
        self.run_plan(service, second, success=True)
        self.assertEqual(service.plans, {})

    def test_a_kept_account_carries_the_key_forward_without_using_it(self):
        service = self.service()
        first, key, _ = self.plan(service)
        kept, none, public = self.plan(service, previous=first, kept=True)
        self.assertIsNone(none)
        self.assertEqual(public, {})
        _, back, public = self.plan(service, previous=kept)
        self.assertEqual(back, key)
        self.assertEqual(public, {"recoveryKeyChanged": False})

    def test_every_plan_method_makes_its_key_through_plan_key(self):
        source = INSTALLERD.read_text()
        for method in ("CreateErasePlan", "CreateCoexistPlan", "CreateManualPlan", "CreateReinstallPlan", "CreatePortablePlan"):
            start = source.index(f"def {method}(")
            body = source[start:source.index("@dbus.service.method", start)]
            self.assertIn("self.plan_key(profile_json, sender,", body, method)
            self.assertNotIn("recovery_key.make()", body, method)
        # The earlier plan is named by id only: no key comes in from the client.
        helper = source[source.index("def plan_key("):source.index("def carry_fields(")]
        self.assertIn('get("previousPlan")', helper)
        self.assertNotIn('get("recoveryKey")', helper)


class PortableUsbCarriesItToo(unittest.TestCase):
    """"Keep me signed in" on every install path, the portable USB included,
    through the same carried() fields and the same userctl skeleton."""

    def test_the_portable_plan_takes_the_same_private_fields(self):
        source = INSTALLERD.read_text()
        self.assertRegex(source, r'sender_keyword="sender"\)\n    def CreatePortablePlan\(self, profile_json, sender=None\)')
        portable = source[source.index("def CreatePortablePlan"):source.index("def plan_with_key")]
        self.assertIn("**self.carried(profile_json, sender)", portable)
        self.assertIn('if not key.startswith("_")', portable, "the reply leaves out the account")

    def portable_first_person(self, plan):
        """apply_portable_profile up to the first person: what it hands provision_first_person,
        the same call every disk install makes (CarriedIntoTheFirstHome covers its stdin)."""
        handed = []

        def provision(*args):
            handed.append(args)
            raise INSTALLER.InstallerError("ACCOUNT_CREATE_FAILED", "stop here")

        drive = pathlib.Path("/run/appmage/live-var-backing")
        with mock.patch.object(INSTALLER, "is_live", return_value=True), \
                mock.patch.object(INSTALLER, "prepare_portable_partitions"), \
                mock.patch.object(INSTALLER, "grow_portable_var", return_value=drive), \
                mock.patch.object(INSTALLER, "ensure_var_subvolumes"), \
                mock.patch.object(INSTALLER, "write_execution_progress"), \
                mock.patch.object(INSTALLER, "provision_first_person", side_effect=provision), \
                mock.patch.object(INSTALLER, "LOG") as log:
            with self.assertRaises(INSTALLER.InstallerError):
                INSTALLER.apply_portable_profile(plan, PASSWORD)
        (args,) = handed
        self.assertEqual(args[0], drive, "made on the drive's var, never the live session's RAM /home")
        return args, log

    def test_portable_setup_hands_the_account_to_the_first_person_on_the_drive(self):
        account = INSTALLER.carried_account(json.dumps({"appmageAccount": ACCOUNT}))
        args, log = self.portable_first_person({"profile": {**PROFILE}, "_recoveryKey": None, "_account": account})
        self.assertEqual(args[3]["refreshToken"], TOKEN)
        self.assertNotIn(TOKEN, logged_text(log))

    def test_without_a_carried_account_portable_setup_sends_none(self):
        args, _log = self.portable_first_person({"profile": {**PROFILE}})
        self.assertIsNone(args[3])


class CarriedIntoTheFirstHome(InstallTimeHomeBase):
    def provision_with(self, fake, account):
        with mock.patch.object(INSTALLER.subprocess, "run", side_effect=fake), \
                mock.patch.object(INSTALLER.time, "sleep"), \
                mock.patch.object(INSTALLER, "LOG") as log:
            INSTALLER.provision_first_person(self.var, PROFILE, PASSWORD, account)
        return log

    def test_the_account_reaches_userctl_on_stdin_only_and_nothing_else_holds_it(self):
        fake = FakeTarget(self.var)
        log = self.provision_with(fake, INSTALLER.carried_account(json.dumps({"appmageAccount": ACCOUNT})))
        (args, stdin, env), = fake.creates()
        self.assertEqual(json.loads(stdin)["appmageAccount"]["refreshToken"], TOKEN)
        for args, _stdin, env in fake.calls:
            self.assertFalse(any(TOKEN in a for a in args), f"token in argv: {args[0]}")
            self.assertFalse(any(TOKEN in str(v) for v in (env or {}).values()), f"token in env: {args[0]}")
        self.assertNotIn(TOKEN.encode(), all_bytes(self.var), "the target's /var never holds it (homed copies the skeleton)")
        self.assertNotIn(TOKEN, logged_text(log))

    def test_without_a_carried_account_userctl_gets_none(self):
        fake = FakeTarget(self.var)
        self.provision_with(fake, None)
        (_args, stdin, _env), = fake.creates()
        self.assertNotIn("appmageAccount", json.loads(stdin))


class UserctlSkeleton(unittest.TestCase):
    def setUp(self):
        self.users = INSTALLER_USERS()
        self.work = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.work, ignore_errors=True)
        self.skel = self.work / "skel"
        (self.skel / ".config").mkdir(parents=True)
        (self.skel / ".bashrc").write_text("# skel\n")
        self.parent = self.work / "run"
        self.parent.mkdir()

    def test_the_skeleton_holds_skel_and_a_private_account_file(self):
        root = self.users.carry_over_skeleton(ACCOUNT, source=str(self.skel), parent=str(self.parent))
        self.assertEqual(root.parent, self.parent)
        self.assertEqual((root / ".bashrc").read_text(), "# skel\n")
        file = root / self.users.CARRY_OVER_RELATIVE
        self.assertEqual(stat.S_IMODE(file.stat().st_mode), 0o600)
        for directory in (root, file.parent, file.parent.parent):
            self.assertEqual(stat.S_IMODE(directory.stat().st_mode), 0o700, directory)
        data = json.loads(file.read_text())
        self.assertEqual(data, {"schemaVersion": 1, "portalUrl": ACCOUNT["portalUrl"], "refreshToken": TOKEN,
                                "account": {"email": ACCOUNT["email"], "name": ACCOUNT["name"], "subscriptionId": "sub-1"}})

    def test_join_at_install_goes_into_the_file_with_the_token(self):
        root = self.users.carry_over_skeleton({**ACCOUNT, "joinAtInstall": True}, source=str(self.skel), parent=str(self.parent))
        self.assertIs(json.loads((root / self.users.CARRY_OVER_RELATIVE).read_text())["joinAtInstall"], True)
        hint = self.users.carry_over_skeleton({"email": "person@example.invalid", "joinAtInstall": True}, source=str(self.skel), parent=str(self.parent))
        self.assertNotIn("joinAtInstall", json.loads((hint / self.users.CARRY_OVER_RELATIVE).read_text()))

    def test_a_hint_has_no_token(self):
        root = self.users.carry_over_skeleton({"email": "person@example.invalid"}, source=str(self.skel), parent=str(self.parent))
        self.assertNotIn("refreshToken", json.loads((root / self.users.CARRY_OVER_RELATIVE).read_text()))

    def test_the_path_matches_the_session(self):
        session = (ROOT / "subsystems/web-runtime/apps/system-ui-server/src/server/helpers/account-carry-over.js").read_text()
        self.assertIn(f'CARRY_OVER_RELATIVE = "{self.users.CARRY_OVER_RELATIVE}"', session)

    def create(self, target_var, payload, first_home=False):
        # Clearing an earlier account's name and UID (create_empty) has its own tests in tests/root1.
        ops = self.users.UserOperations(service=None, target_var=target_var)
        seen = {}

        def run(args, *, input_text=None, timeout=120, check=True):
            if args[0] == "homectl" and args[1] == "create":
                record = json.loads(input_text)
                seen["record"] = record
                skeleton = record.get("skeletonDirectory")
                seen["skeleton_existed"] = bool(skeleton) and pathlib.Path(skeleton).is_dir()
                if skeleton:
                    seen["file"] = (pathlib.Path(skeleton) / self.users.CARRY_OVER_RELATIVE).read_text()
            return mock.Mock(returncode=0, stdout="$6$hash\n", stderr="")

        with mock.patch.object(ops, "run", side_effect=run), \
                mock.patch.object(ops, "existing_record", return_value=None), \
                mock.patch.object(ops, "storage_for", return_value="subvolume"), \
                mock.patch.object(ops, "provision_user_storage"), \
                mock.patch.object(ops, "create_empty", side_effect=lambda _name, _record, make: make()), \
                mock.patch.object(self.users, "SKELETON_SOURCE", str(self.skel)), \
                mock.patch.object(self.users, "SKELETON_PARENT", str(self.parent)), \
                mock.patch.object(self.users, "LOG") as log:
            ops.create("meera", {"password": PASSWORD, "storage": "subvolume", **payload}, first_home=first_home)
        return seen, log

    def test_target_mode_gives_homed_the_skeleton_and_removes_it_afterwards(self):
        seen, log = self.create(str(self.work / "var"), {"appmageAccount": ACCOUNT})
        self.assertTrue(seen["skeleton_existed"])
        self.assertIn(TOKEN, seen["file"])
        self.assertEqual(list(self.parent.iterdir()), [], "the tmpfs copy is gone after create")
        self.assertNotIn(TOKEN, logged_text(log))
        self.assertNotIn(TOKEN, json.dumps({k: v for k, v in seen["record"].items() if k != "secret"}))

    def test_the_portable_first_home_gives_homed_the_skeleton_too(self):
        seen, log = self.create(None, {"appmageAccount": ACCOUNT}, first_home=True)
        self.assertTrue(seen["skeleton_existed"])
        self.assertIn(TOKEN, seen["file"])
        self.assertEqual(list(self.parent.iterdir()), [], "the tmpfs copy is gone after create")
        self.assertNotIn(TOKEN, logged_text(log))

    def test_outside_the_installer_an_account_in_the_payload_is_ignored(self):
        seen, _log = self.create(None, {"appmageAccount": ACCOUNT})
        self.assertNotIn("skeletonDirectory", seen["record"])
        self.assertEqual(list(self.parent.iterdir()), [])

    def test_root1_callers_cannot_pass_one(self):
        source = (ROOT / "mkosi.extra/usr/lib/appmage/appmage_dbus_server/users.py").read_text()
        manage = source[source.index("    def manage("):source.index("    def manage_group(")]
        self.assertIn('payload.pop("appmageAccount", None)', manage)
        self.assertIn('payload.pop("carry", None)', manage)


class CarriedFilesAndSettings(unittest.TestCase):
    """Installer step "What comes with you": files saved while trying and portable settings go
    into the new encrypted home with the account file; the source is the plan maker's live home."""

    def setUp(self):
        self.users = INSTALLER_USERS()
        self.work = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.work, ignore_errors=True)
        self.home = self.work / "live-home"
        (self.home / "Documents/notes").mkdir(parents=True)
        (self.home / "Documents/notes/a.txt").write_text("hello")
        (self.home / "Pictures").mkdir()
        (self.home / "Pictures/p.png").write_bytes(b"x" * 100)
        os.symlink("/etc/passwd", self.home / "Documents/link")
        (self.home / ".secret").write_text("not carried")
        self.parent = self.work / "run"
        self.parent.mkdir()

    def profile(self, **extra):
        return json.dumps({**PROFILE, "password": PASSWORD, **extra})

    def test_only_known_folders_from_the_live_home_with_their_size(self):
        carry = INSTALLER.carried_files(self.profile(carryFiles={"folders": ["Documents", "Pictures", "../etc", ".secret", "Music"]}),
                                        1000, home=str(self.home))
        self.assertEqual(carry["folders"], ["Documents", "Pictures"])
        self.assertEqual(carry["bytes"], 105)
        self.assertEqual(carry["home"], str(self.home))

    def test_too_much_is_refused_with_its_own_code(self):
        with mock.patch.object(INSTALLER, "CARRY_FILES_MAX_BYTES", 50):
            with self.assertRaises(INSTALLER.InstallerError) as refused:
                INSTALLER.carried_files(self.profile(carryFiles={"folders": ["Pictures"]}), 1000, home=str(self.home))
        self.assertEqual(refused.exception.code, "CARRY_TOO_LARGE")

    def test_settings_are_checked_and_size_limited(self):
        carry = INSTALLER.carried_files(self.profile(portableSettings={"locale": {"language": "de"}, "Bad Name": {"x": 1}, "dock": "x"}), 1000)
        self.assertEqual(carry, {"settings": {"locale": {"language": "de"}}})
        big = {"locale": {"language": "x" * (300 * 1024)}}
        self.assertEqual(INSTALLER.carried_files(self.profile(portableSettings=big), 1000), {})
        self.assertEqual(INSTALLER.carried_files(self.profile(), 1000), {})

    def test_files_must_fit_the_targets_real_free_space(self):
        # disk-encryption-and-home-storage.md §5.5: the home shares var, so the target's free space bounds the files
        # (with a reserve); what does not fit is left out, the settings still come along.
        gib = 1 << 30
        carry = {"home": "/var/home/appmage", "folders": ["Documents"], "bytes": 3 * gib,
                 "settings": {"locale": {"language": "de"}}}
        usage = lambda free: mock.patch.object(INSTALLER.shutil, "disk_usage", return_value=mock.Mock(free=free))
        with usage(10 * gib):
            self.assertEqual(INSTALLER.carry_that_fits("/t", carry), carry)
        with usage(4 * gib), mock.patch.object(INSTALLER, "LOG"):
            self.assertEqual(INSTALLER.carry_that_fits("/t", carry), {"settings": {"locale": {"language": "de"}}})
            self.assertIsNone(INSTALLER.carry_that_fits("/t", {k: v for k, v in carry.items() if k != "settings"}))
        self.assertFalse(hasattr(INSTALLER, "carry_room_problem"))

    def test_the_live_home_is_read_under_var_home(self):
        entry = mock.Mock(pw_dir="/home/appmage")
        with mock.patch.object(INSTALLER.pwd, "getpwuid", return_value=entry), \
                mock.patch.object(INSTALLER.pathlib.Path, "is_dir", lambda self: str(self) == "/var/home/appmage.homedir"), \
                mock.patch.object(INSTALLER.pathlib.Path, "is_symlink", lambda self: False):
            self.assertEqual(str(INSTALLER.live_home_source(1000)), "/var/home/appmage.homedir")
        with mock.patch.object(INSTALLER.pwd, "getpwuid", return_value=mock.Mock(pw_dir="/root")):
            self.assertIsNone(INSTALLER.live_home_source(0))

    def test_the_skeleton_takes_the_folders_and_a_private_settings_file(self):
        carry = {"home": str(self.home), "folders": ["Documents", "Pictures"], "bytes": 105,
                 "settings": {"locale": {"language": "de"}}}
        root = self.users.carry_over_skeleton(None, carry=carry, source=str(self.work / "no-skel"), parent=str(self.parent))
        self.assertEqual((root / "Documents/notes/a.txt").read_text(), "hello")
        self.assertTrue((root / "Documents/link").is_symlink())
        self.assertEqual((root / "Pictures/p.png").stat().st_size, 100)
        self.assertFalse((root / ".secret").exists())
        self.assertFalse((root / self.users.CARRY_OVER_RELATIVE).exists(), "no account, no account file")
        file = root / self.users.CARRIED_SETTINGS_RELATIVE
        self.assertEqual(stat.S_IMODE(file.stat().st_mode), 0o600)
        self.assertEqual(json.loads(file.read_text()), {"schemaVersion": 1, "settings": {"locale": {"language": "de"}}})
        self.assertEqual(stat.S_IMODE(root.stat().st_mode), 0o700)

    def test_the_settings_path_matches_the_session(self):
        session = (ROOT / "subsystems/web-runtime/apps/system-ui-server/src/server/helpers/portable-settings-carry-over.js").read_text()
        self.assertIn(f'CARRIED_SETTINGS_RELATIVE = "{self.users.CARRIED_SETTINGS_RELATIVE}"', session)

    def create(self, payload, disk_size=4 << 30):
        ops = self.users.UserOperations(service=None, target_var=str(self.work / "var"))
        seen = {}

        def run(args, *, input_text=None, timeout=120, check=True):
            if args[0] == "homectl" and args[1] == "create":
                skeleton = pathlib.Path(json.loads(input_text)["skeletonDirectory"])
                seen["files"] = sorted(str(p.relative_to(skeleton)) for p in skeleton.rglob("*"))
            return mock.Mock(returncode=0, stdout="$6$hash\n", stderr="")

        with mock.patch.object(ops, "run", side_effect=run), \
                mock.patch.object(ops, "existing_record", return_value=None), \
                mock.patch.object(ops, "storage_for", return_value="subvolume"), \
                mock.patch.object(self.users, "SKELETON_SOURCE", str(self.work / "no-skel")), \
                mock.patch.object(self.users, "SKELETON_PARENT", str(self.parent)):
            ops.create("meera", {"password": PASSWORD, "storage": "subvolume", **payload})
        return seen

    def test_userctl_puts_them_in_the_new_home_and_removes_the_copy(self):
        seen = self.create({"carry": {"home": str(self.home), "folders": ["Documents"], "bytes": 5}})
        self.assertIn("Documents/notes/a.txt", seen["files"])
        self.assertEqual(list(self.parent.iterdir()), [])

    def test_settings_alone_still_reach_the_new_home(self):
        # The installer daemon leaves out files that do not fit the target (carry_that_fits,
        # test_files_must_fit_the_targets_real_free_space); the settings still come along.
        seen = self.create({"carry": {"settings": {"locale": {"language": "de"}}}})
        self.assertNotIn("Documents/notes/a.txt", seen["files"])
        self.assertIn(self.users.CARRIED_SETTINGS_RELATIVE, seen["files"])


if __name__ == "__main__":
    unittest.main()
