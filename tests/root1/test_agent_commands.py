"""Root1's half of the Assistant's root jobs in its terminal."""
from __future__ import annotations
import hashlib, json, os, pathlib, stat, subprocess, sys, tempfile, unittest
from types import SimpleNamespace
from unittest import mock
ROOT = pathlib.Path(__file__).resolve().parents[2]; sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
import dbus
from appmage_dbus_server import agent_commands
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from root1_call import Root, administrator, denied, refused_callers  # noqa: E402

JOB = "0123456789abcdef"


class FakeService:
    def spend_root_job(self, uid, digest):
        self.spent.append((uid, digest))
        return self.approved
    def __init__(self, uid=1000):
        self.uid = uid
        self.approved = True
        self.spent = []
        self.log = mock.Mock()
    def sender_uid(self, _sender): return self.uid


def pts_stat(uid=1000, char=True):
    return lambda _path: SimpleNamespace(st_mode=(stat.S_IFCHR if char else stat.S_IFREG) | 0o620, st_uid=uid)


class Harness:
    def __init__(self, service=None, root=None, code=0, hang=False, tty_uid=1000, char=True):
        self.service = service or FakeService()
        self.root = root or administrator()
        self.commands, self.pending = [], []
        self.state = pathlib.Path(tempfile.mkdtemp())
        self.code, self.hang = code, hang
        self.ops = agent_commands.AgentCommandOperations(self.service, runner=self.runner, spawn=self.pending.append,
                                                         state_dir=self.state, stat=pts_stat(tty_uid, char))
        self.script_seen = None
    def runner(self, command, **kwargs):
        self.commands.append(command)
        if command[0] == agent_commands.SYSTEMD_RUN:
            if "/usr/bin/bash" in command:
                self.script_seen = pathlib.Path(command[-1]).read_text()
            if self.hang:
                raise subprocess.TimeoutExpired(command, kwargs.get("timeout"))
            return SimpleNamespace(returncode=self.code)
        return SimpleNamespace(returncode=0)
    def start(self, **request):
        payload = {"id": JOB, "cwd": "/tmp", "timeout": 120, "tty": "/dev/pts/3", **request}
        return json.loads(self.root.call("RunAgentTerminal", self.ops.start, json.dumps(payload), sender=":1.42"))
    def finish(self):
        for job in self.pending: job()
        return json.loads((self.state / "status" / "1000" / f"{JOB}.json").read_text())


def error_of(fn):
    try:
        fn()
    except denied(dbus) as exc:
        return exc
    raise AssertionError("no error")


class TerminalJobTests(unittest.TestCase):
    def test_erasing_an_account_is_refused_at_once_and_the_job_is_marked(self):
        for argv in (["os-cfg", "user", "delete", "dee", "--erase"], ["os-cfg", "user", "erase-kept", "x"],
                     ["os-cfg", "user", "--", "delete", "dee", "--erase"], ["os-cfg", "us'er'", "del\\ete", "dee", "--er\"ase\""],
                     ["homectl", "remove", "dee"], ["/usr/bin/userdel", "-r", "dee"], ["rm", "-rf", "/var/lib/appmage/removed-accounts"]):
            self.assertIn("Only a person", str(agent_commands.exclusion(argv)), argv)
            self.assertIn("Only a person", str(agent_commands.script_exclusion("set -e\n" + " ".join(argv))), argv)
        for argv in (["os-cfg", "user", "delete", "dee"], ["homectl", "inspect", "dee"], ["os-cfg", "user", "list"]):
            self.assertFalse(agent_commands.exclusion(argv), argv)
        h = Harness()
        h.start(argv=["id"])
        h.finish()
        self.assertIn("--setenv=APPMAGE_ACTOR=assistant", h.commands[0])

    def test_argv_runs_on_the_callers_terminal_in_a_transient_unit_and_reports_its_exit(self):
        h = Harness(code=3)
        reply = h.start(argv=["pacman", "-S", "--noconfirm", "htop; rm -rf /"])
        self.assertEqual({"ok": True, "id": JOB, "unit": f"appmage-agent-root-{JOB}"}, reply)
        self.assertEqual([("org.appmage.agent.run-privileged", True)], h.root.asked)
        self.assertEqual([], h.commands, "starting returns at once; the wait is off the bus loop")
        status = h.finish()
        command = h.commands[0]
        self.assertEqual(agent_commands.SYSTEMD_RUN, command[0])
        self.assertIn("--wait", command); self.assertNotIn("--pipe", command); self.assertNotIn("--pty", command)
        for stream in ("StandardInput", "StandardOutput", "StandardError"):
            self.assertIn(f"{stream}=file:/dev/pts/3", command, "the terminal is a plain file, never the controlling tty")
        self.assertIn("--working-directory=/tmp", command); self.assertIn("RuntimeMaxSec=120", command)
        self.assertEqual(["pacman", "-S", "--noconfirm", "htop; rm -rf /"], command[command.index("--") + 1:], "argv as-is, never a shell string")
        self.assertEqual(3, status["exitCode"]); self.assertFalse(status["timedOut"])
        mode = (h.state / "status" / "1000" / f"{JOB}.json").stat().st_mode & 0o777
        self.assertEqual(0o644, mode, "the waiting terminal job (the user) can read its status")
        events = [c.args[1] for c in h.service.log.event.call_args_list]
        self.assertEqual(["agent.privileged.start", "agent.privileged.finish"], events)

    def test_a_script_runs_only_if_it_is_exactly_the_approved_one(self):
        script = "set -e\npacman -S --noconfirm htop\nsystemctl restart iwd\n"
        digest = hashlib.sha256(script.encode()).hexdigest()
        h = Harness()
        wrong = error_of(lambda: h.start(script=script, sha256="0" * 64))
        self.assertEqual("org.appmage.Root1.Error.NotAuthorized", wrong.get_dbus_name())
        self.assertIn("SHA-256", str(wrong))
        h.start(script=script, sha256=digest)
        stored = h.state / "scripts" / f"{JOB}.sh"
        self.assertEqual(0o700, (h.state / "scripts").stat().st_mode & 0o777, "root-only directory")
        h.finish()
        self.assertEqual(["/usr/bin/bash", str(stored)], h.commands[0][-2:])
        self.assertEqual(script, h.script_seen)
        self.assertFalse(stored.exists(), "removed after the job")
        start = h.service.log.event.call_args_list[0]
        self.assertEqual(digest, start.kwargs["script_sha256"], "the audit names the exact script")

    def test_scripts_hit_the_same_hard_exclusions(self):
        for script, why in [("visudo -f /etc/sudoers.d/x\n", "sudoers"), ("sudo id\n", "sudo"), ("dd if=/dev/zero of=/dev/sdb\n", "raw disk"),
                            ("rm -rf /boot/EFI\n", "boot partition"), ("systemctl stop polkit\n", "polkit"), ("x=$(pkexec id)\n", "pkexec")]:
            h = Harness()
            exc = error_of(lambda: h.start(script=script, sha256=hashlib.sha256(script.encode()).hexdigest()))
            self.assertIn(why, str(exc), script)
            self.assertEqual([], h.pending, script)
        self.assertIsNone(agent_commands.script_exclusion("ls /bootstrap\npacman -Syu --noconfirm\nbash ./build.sh\n"))

    def test_the_terminal_must_be_the_callers_own_pty(self):
        for kwargs, tty, name in [({}, "/dev/tty1", "InvalidArgument"), ({}, "/dev/pts/3/../../sda", "InvalidArgument"),
                                  ({"tty_uid": 0}, "/dev/pts/3", "NotAuthorized"), ({"char": False}, "/dev/pts/3", "NotAuthorized")]:
            h = Harness(**kwargs)
            exc = error_of(lambda: h.start(argv=["id"], tty=tty))
            self.assertEqual(f"org.appmage.Root1.Error.{name}", exc.get_dbus_name(), (kwargs, tty))
            self.assertEqual([], h.pending)

    def test_a_job_runs_only_when_its_own_digest_was_approved(self):
        h = Harness()
        h.start(argv=["id"])
        self.assertEqual([(1000, agent_commands.job_digest(argv=["id"]))], h.service.spent)
        h = Harness()
        h.service.approved = False
        self.assertEqual("org.appmage.Root1.Error.NotAuthorized", error_of(lambda: h.start(argv=["id"])).get_dbus_name())
        self.assertEqual([], h.pending)

    def test_polkit_denial_runs_nothing(self):
        for why, root in refused_callers().items():
            with self.subTest(why):
                h = Harness(root=root)
                self.assertEqual("org.appmage.Root1.Error.NotAuthorized", error_of(lambda: h.start(argv=["id"])).get_dbus_name())
                self.assertEqual([], h.pending)

    def test_hard_exclusions_are_enforced_here(self):
        for argv, why in [
            (["bash", "-c", "id"], "bash"), (["/usr/bin/sudo", "id"], "sudo"), (["env", "id"], "env"),
            (["python3", "-c", "import os"], "inline"), (["dd", "if=/dev/zero", "of=/dev/sdb"], "raw disk"),
            (["mkfs.ext4", "/dev/nvme0n1p2"], "raw disk"), (["rm", "-rf", "/boot/EFI"], "boot partition"),
            (["systemctl", "stop", "polkit.service"], "polkit"), (["cp", "x", "/etc/sudoers.d/agent"], "sudoers"),
            (["systemctl", "stop", "appmage-dbus-server.service"], "privileged service"), (["bootctl", "remove"], "bootctl"),
            (["tee", "/proc/sysrq-trigger"], "emergency"), (["wipefs", "--all", "--device=/dev/sda"], "raw disk"),
        ]:
            h = Harness()
            self.assertIn(why, str(error_of(lambda: h.start(argv=argv))), argv)
            self.assertEqual([], h.pending, argv)

    def test_ordinary_admin_commands_are_not_excluded(self):
        for argv in (["pacman", "-S", "htop"], ["systemctl", "restart", "iwd.service"], ["python3", "/root/fix.py"],
                     ["ls", "/bootstrap"], ["journalctl", "-u", "sshd", "-n", "50"], ["lsblk"]):
            self.assertIsNone(agent_commands.exclusion(argv), argv)

    def test_request_is_validated_again(self):
        for request in [{"argv": []}, {"argv": ["ls", "a\0b"]}, {"argv": ["bin/ls"]}, {"argv": ["ls"], "cwd": "relative"},
                        {"argv": ["ls"], "cwd": "/tmp/../etc"}, {"argv": ["ls"], "timeout": 0}, {"argv": ["ls"], "timeout": 6 * 3600 + 1},
                        {"argv": ["ls"], "id": "../x"}, {"script": "", "sha256": ""}]:
            h = Harness()
            exc = error_of(lambda: h.start(**request))
            self.assertEqual("org.appmage.Root1.Error.InvalidArgument", exc.get_dbus_name(), request)

    def test_timeout_stops_the_unit_and_says_so(self):
        h = Harness(hang=True)
        h.start(argv=["sleep", "999"], timeout=1)
        status = h.finish()
        self.assertTrue(status["timedOut"]); self.assertEqual(124, status["exitCode"])
        self.assertEqual([agent_commands.SYSTEMCTL, "stop", f"appmage-agent-root-{JOB}.service"], h.commands[1])

    def test_ctrl_c_reaches_only_the_callers_own_running_job(self):
        h = Harness()
        h.start(argv=["pacman", "-Syu"])
        # The window may have closed during a long job; only the session agent may ask.
        Root().call("SignalAgentTerminal", h.ops.signal, JOB, "INT", sender=":1.42")
        self.assertEqual("org.appmage.Root1.Error.NotAuthorized",
                         error_of(lambda: Root(agent=False).call("SignalAgentTerminal", self.fail, JOB, "INT")).get_dbus_name())
        self.assertEqual([agent_commands.SYSTEMCTL, "kill", "--signal=SIGINT", "--kill-whom=all", f"appmage-agent-root-{JOB}.service"], h.commands[-1])
        self.assertIn("signal", str(error_of(lambda: h.ops.signal(JOB, "HUP", ":1.42"))))
        other = agent_commands.AgentCommandOperations(FakeService(uid=1001), runner=h.runner, state_dir=h.state)
        other.jobs = h.ops.jobs
        self.assertEqual("org.appmage.Root1.Error.NotFound", error_of(lambda: other.signal(JOB, "KILL", ":1.43")).get_dbus_name())
        h.finish()
        self.assertEqual("org.appmage.Root1.Error.NotFound", error_of(lambda: h.ops.signal(JOB, "INT", ":1.42")).get_dbus_name(), "finished jobs are gone")

    def test_a_job_id_runs_once_at_a_time(self):
        h = Harness()
        h.start(argv=["id"])
        self.assertIn("already in use", str(error_of(lambda: h.start(argv=["id"]))))


if __name__ == "__main__":
    unittest.main()
