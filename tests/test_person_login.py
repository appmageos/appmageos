"""What a person's login finds: one SSH agent and the Docker interface, both started at the first use, and the same
Flatpak apps over SSH as in App Center (ssh-keys-and-container-interface.md). On 0.3.1 the container socket was named in
DOCKER_HOST but off, there was no agent, and `flatpak list` over SSH was empty."""
import configparser
import os
from pathlib import Path
import re
import socket
import subprocess
import tempfile
import unittest

REPO = Path(__file__).resolve().parents[1]
EXTRA = REPO / "mkosi.extra"
UNITS = EXTRA / "usr/lib/systemd/user"
PROFILE = EXTRA / "etc/profile.d/appmage-session.sh"
ENV_GENERATOR = Path("/usr/lib/systemd/user-environment-generators/30-systemd-environment-d-generator")


class PersonLogin(unittest.TestCase):
    def test_both_sockets_are_on_for_people_only(self):
        for unit in ("podman.socket", "ssh-agent.socket"):
            link = UNITS / "sockets.target.wants" / unit
            self.assertTrue(link.is_symlink(), unit)
            self.assertEqual(os.readlink(link), f"../{unit}")
            rule = configparser.ConfigParser(strict=False, interpolation=None)
            text = (UNITS / f"{unit}.d/50-appmage-people.conf").read_text()
            rule.read_string(text)
            self.assertEqual(rule.sections(), ["Unit"])
            self.assertIn("ConditionUser=!greeter", text)
            self.assertIn("ConditionUser=!root", text)

    def test_the_container_socket_is_only_ever_the_persons(self):
        system = [p for p in (EXTRA / "usr/lib/systemd/system").rglob("*") if "podman" in str(p.relative_to(EXTRA))]
        system += [p for p in (EXTRA / "etc/systemd/system").rglob("*") if "podman" in str(p.relative_to(EXTRA))]
        started = [str(p.relative_to(EXTRA)) for p in system if p.name.startswith("podman.socket") or re.search(r"\.(wants|requires|upholds)$", p.parent.name)]
        self.assertEqual(started, [], "root's container interface stays off")
        for part in system:
            # A condition for the service may be there; nothing in it may start the service or open its socket.
            if part.is_file():
                self.assertNotRegex(part.read_text(), r"(?m)^\s*(ListenStream|WantedBy|RequiredBy|UpheldBy|Also|ExecStart)\s*=", str(part))
        presets = "".join(p.read_text() for p in (EXTRA / "usr/lib/systemd/system-preset").glob("*.preset"))
        self.assertNotIn("enable podman", presets)

    def test_there_is_one_agent_and_everybody_names_the_same(self):
        self.assertIn("/usr/lib/systemd/user/sockets.target.wants/gpg-agent-ssh.socket", (REPO / "mkosi.conf").read_text().split("RemoveFiles=")[1])
        self.assertEqual(self.agent_lines(EXTRA / "usr/lib/environment.d/50-appmage-ssh-agent.conf"), ["SSH_AUTH_SOCK=${XDG_RUNTIME_DIR}/ssh-agent.socket"])
        unit = REPO / "subsystems/web-runtime/apps/user-session-server/systemd/user-session-server@.service"
        self.assertEqual(self.agent_lines(unit), ["Environment=SSH_AUTH_SOCK=/run/user/%i/ssh-agent.socket"])

    @staticmethod
    def agent_lines(path):
        return [line for line in path.read_text().splitlines() if "SSH_AUTH_SOCK=" in line and not line.startswith("#")]

    @unittest.skipUnless(ENV_GENERATOR.exists(), "systemd's environment.d generator is not here")
    def test_systemd_fills_in_the_runtime_folder(self):
        with tempfile.TemporaryDirectory() as home:
            folder = Path(home) / "environment.d"
            folder.mkdir()
            (folder / "50-appmage-ssh-agent.conf").write_text((EXTRA / "usr/lib/environment.d/50-appmage-ssh-agent.conf").read_text())
            out = subprocess.run([str(ENV_GENERATOR)], env={"XDG_CONFIG_HOME": home, "HOME": home, "XDG_RUNTIME_DIR": "/run/user/1234", "PATH": "/usr/bin"},
                                 capture_output=True, text=True, check=True).stdout
        self.assertIn("SSH_AUTH_SOCK=/run/user/1234/ssh-agent.socket", out.splitlines())

    def login(self, environment, dirs="FLATPAK_USER_DIR=/data/flatpak\nXDG_DATA_HOME=/x\n", agent=True):
        with tempfile.TemporaryDirectory() as runtime, socket.socket(socket.AF_UNIX) as listener:
            if agent:
                listener.bind(f"{runtime}/ssh-agent.socket")
            env_file = Path(runtime) / "dirs.env"
            if dirs is not None:
                env_file.write_text(dirs)
            script = f'set -eu; . "{PROFILE}"; echo "${{SSH_AUTH_SOCK-none}}"; echo "${{FLATPAK_USER_DIR-none}}"; echo "${{appmage_dirs-none}}"'
            env = {"PATH": "/usr/bin:/bin", "XDG_RUNTIME_DIR": runtime, "APPMAGE_USER_DIRS_ENV": str(env_file), **environment}
            out = subprocess.run(["sh", "-c", script], env=env, capture_output=True, text=True, check=True).stdout
            return out.replace(runtime, "RUN").splitlines()

    def test_a_login_over_ssh_finds_the_agent_and_the_flatpak_apps(self):
        self.assertEqual(self.login({}), ["RUN/ssh-agent.socket", "/data/flatpak", "none"])

    def test_what_is_there_already_stays_and_what_is_missing_is_not_invented(self):
        self.assertEqual(self.login({"SSH_AUTH_SOCK": "/forwarded", "FLATPAK_USER_DIR": "/mine"}), ["/forwarded", "/mine", "none"])
        self.assertEqual(self.login({}, dirs=None, agent=False), ["none", "none", "none"])
        self.assertEqual(self.login({}, dirs="XDG_DATA_HOME=/x\n"), ["RUN/ssh-agent.socket", "none", "none"])

    def test_a_key_is_asked_for_once(self):
        lines = [line for line in (EXTRA / "etc/ssh/ssh_config.d/50-appmage.conf").read_text().splitlines() if not line.startswith("#")]
        self.assertEqual(lines, ["AddKeysToAgent yes"])


if __name__ == "__main__":
    unittest.main()
