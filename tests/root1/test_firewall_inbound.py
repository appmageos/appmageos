"""Inbound is dropped by default: the rules as rendered, and as the kernel applies them.

firewall-and-supernet-routing-policy.md "Inbound". The second class needs unprivileged network
namespaces and nft; it is skipped where they are missing."""
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import firewall, remote_login  # noqa: E402

UNITS = subprocess.CompletedProcess


def chain(rules, name="input"):
    return rules.split(f"chain {name} {{", 1)[1].split("\n  }", 1)[0].splitlines()


class RenderedRules(unittest.TestCase):
    def test_what_is_not_declared_is_dropped(self):
        rules = chain(firewall.render_ruleset(firewall.default_policy()))
        self.assertIn("policy drop;", rules[0])
        accepted = [line.split('comment "')[1].rstrip('"') for line in rules if "accept comment" in line]
        self.assertEqual(set(accepted), {name for name, _match, _reason in firewall.OPENINGS} | {"guests"})
        self.assertTrue(all(reason for _name, _match, reason in firewall.OPENINGS))
        self.assertNotIn("dport 22", "\n".join(rules))

    def test_every_opening_is_documented(self):
        spec = (ROOT / "project/docs/architecture/specs/firewall-and-supernet-routing-policy.md").read_text()
        for name, _match, _reason in firewall.OPENINGS:
            self.assertIn(f"`{name}`", spec)

    def test_a_persons_own_rule_comes_before_the_openings(self):
        policy = firewall.validate_policy({"customRules": [
            {"port": 8080, "action": "accept"}, {"port": 5353, "protocol": "udp", "action": "drop"}]})
        rules = chain(firewall.render_ruleset(policy))
        self.assertIn("    tcp dport 8080 accept", rules)
        self.assertLess(rules.index("    udp dport 5353 drop"), next(i for i, r in enumerate(rules) if '"mdns"' in r))

    def test_a_guest_without_host_access_still_gets_an_address(self):
        policy = firewall.validate_policy({"workloads": [{"zone": "incus", "interfaces": ["incusbr0"], "hostAccess": False}]})
        rules = chain(firewall.render_ruleset(policy))
        allow = next(i for i, r in enumerate(rules) if '"incusbr0" }' in r and "{ 53, 67, 547 } accept" in r)
        self.assertEqual(rules[allow + 1].strip(), 'iifname { "incusbr0" } drop')
        self.assertLess(allow + 1, next(i for i, r in enumerate(rules) if 'iifname "incusbr*" accept' in r))

    def test_remote_login_opens_the_servers_own_ports_only_while_it_is_on(self):
        config = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        for on, text, want in ((False, "Port 2222\n", []), (True, "#Port 22\n", [22]), (True, "Port 2222 # ours\n", [2222])):
            (config / "sshd_config").write_text(text)
            run = lambda *_a, **_k: UNITS([], 0, "enabled\n" if on else "disabled\n", "")  # noqa: E731
            self.assertEqual(firewall.remote_login_ports(run, config), want)

    def test_the_remote_login_switch_applies_the_firewall(self):
        service = mock.Mock()
        with mock.patch.object(remote_login, "_systemctl", return_value=UNITS([], 0, "enabled", "")):
            for on in (True, False):
                remote_login.RemoteLoginOperations(service).set(on, ":1.5")
        self.assertEqual(service.firewall.apply.call_count, 2)

    def test_a_policy_that_cannot_be_applied_at_boot_gives_the_default_one(self):
        loader = SourceFileLoader("appmage_firewall_apply", str(ROOT / "mkosi.extra/usr/lib/appmage/appmage-firewall-apply"))
        boot = module_from_spec(spec_from_loader(loader.name, loader))
        loader.exec_module(boot)
        applied = []

        class Operations:
            store = mock.Mock(get=mock.Mock(side_effect=ValueError("unreadable")))

            def __init__(self, *_a): pass
            def apply_record(self, record, _previous): applied.append(record)
        with mock.patch.multiple(boot, FirewallOperations=Operations, FirewallStore=mock.Mock(), LOG=mock.Mock()), \
             mock.patch.object(boot, "MeshOperations") as mesh, \
             mock.patch.object(boot.BootService, "run_command", side_effect=subprocess.CalledProcessError(1, "nft")):
            boot.main()
        self.assertEqual([r["enabled"] for r in applied], [True])
        mesh.return_value.apply.assert_called_once_with([])
        with mock.patch.object(boot, "MeshOperations") as mesh:
            boot.deny_mesh_until_configured(mock.Mock())
        mesh.assert_not_called()  # a running mesh keeps its list


# Host namespace: veth "lan0" 192.168.7.1; peer namespace: 192.168.7.2 connects to it.
KERNEL = r"""
set -e
ip link set lo up
unshare -n sleep 60 & peer=$!
trap 'kill $peer' EXIT
sleep 0.3
ip link add lan0 type veth peer name eth0 netns $peer
ip addr add 192.168.7.1/24 dev lan0; ip link set lan0 up
in_peer() { nsenter -t $peer -n "$@"; }
in_peer ip addr add 192.168.7.2/24 dev eth0; in_peer ip link set eth0 up
nft -f "$1"
python3 - "$peer" <<'PY'
import socket, subprocess, sys, time
peer = sys.argv[1]
def reach(kind, port, sport=0):
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM if kind == "tcp" else socket.SOCK_DGRAM)
    s.bind(("0.0.0.0", port)); s.settimeout(0.7)
    if kind == "tcp": s.listen()
    code = ("import socket,sys;k,p,q=sys.argv[1:];s=socket.socket(socket.AF_INET,socket.SOCK_STREAM if k=='tcp' else socket.SOCK_DGRAM);"
            "s.settimeout(0.6);s.bind(('192.168.7.2',int(q)));s.connect(('192.168.7.1',int(p)));s.send(b'x')")
    subprocess.run(["nsenter", "-t", peer, "-n", "python3", "-c", code, kind, str(port), str(sport)], capture_output=True)
    try:
        s.accept() if kind == "tcp" else s.recv(1); return "open"
    except TimeoutError:
        return "closed"
    finally:
        s.close()
for case in (("tcp", 8088), ("tcp", 9000), ("tcp", 22), ("udp", 5353), ("udp", 40000), ("udp", 40001, 161), ("udp", 41641), ("tcp", 47900)):
    print(*case[:2], reach(*case))
print("ping", subprocess.run(["nsenter", "-t", peer, "-n", "ping", "-c1", "-W1", "192.168.7.1"], capture_output=True).returncode)
PY
"""


class KernelRules(unittest.TestCase):
    def test_only_the_openings_are_reachable(self):
        if not all(map(shutil.which, ("nft", "unshare", "nsenter", "ip"))) \
                or subprocess.run(["unshare", "-rn", "nft", "list", "ruleset"], capture_output=True).returncode:
            self.skipTest("no unprivileged network namespaces with nft here")
        policy = firewall.validate_policy({"customRules": [{"port": 9000, "action": "accept"}]})
        with tempfile.NamedTemporaryFile("w", suffix=".nft") as rules:
            rules.write(firewall.render_ruleset(policy, [22]))
            rules.flush()
            result = subprocess.run(["unshare", "-rnm", "bash", "-c", KERNEL, "test", rules.name],
                                    capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.split("\n")[:-1], [
            "tcp 8088 closed", "tcp 9000 open", "tcp 22 open", "udp 5353 open", "udp 40000 closed",
            "udp 40001 open", "udp 41641 open", "tcp 47900 open", "ping 0"])


if __name__ == "__main__":
    unittest.main()
