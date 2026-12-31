"""Inbound is dropped by default: the rules as rendered, and as the kernel applies them.

firewall-and-supernet-routing-policy.md "Inbound". The second class needs unprivileged network
namespaces and nft; it is skipped where they are missing."""
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
import json
import os
import pathlib
import re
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

    def test_no_rule_cuts_the_desktop_off_from_its_own_server(self):
        for direction, name in (("inbound", "input"), ("outbound", "output")):
            policy = firewall.validate_policy({"customRules": [{"direction": direction, "port": 7070, "action": "drop", "protocol": "both"}]})
            rules = [line.strip() for line in firewall.render_ruleset(policy).split(f"chain {name} {{", 1)[1].split("  }", 1)[0].splitlines()]
            own = next(i for i, rule in enumerate(rules) if 'name "lo" accept' in rule)
            for protocol in ("tcp", "udp"):
                self.assertLess(own, rules.index(f"{protocol} dport 7070 drop"), name)

    def guests(self, *workloads, rules=()):
        policy = firewall.validate_policy({"workloads": list(workloads), "customRules": list(rules)})
        return chain(firewall.render_guests(policy), "guests")

    def test_guests_get_names_and_addresses_and_reach_the_computer_only_when_allowed(self):
        closed = self.guests()
        self.assertEqual(closed[-1].strip(), "drop")
        self.assertEqual([r.strip() for r in closed[1:]], [
            'iifname { "podman*", "cni*" } accept', *(f'{match} accept comment "{name}"' for name, match in firewall.GUEST_SERVICES), "drop"])
        for zone, bridge in (("incus", "incusbr0"), ("virtual-machine", "virbr0"), ("android", "waydroid0")):
            self.assertEqual(self.guests({"zone": zone, "interfaces": [bridge]}), closed, "off unless it is switched on")
            self.assertIn(f'    iifname {{ "{bridge}" }} accept', self.guests({"zone": zone, "interfaces": [bridge], "hostAccess": True}))
        self.assertIn('    iifname { "podman*", "cni*" } iifname != { "podman0" } accept', self.guests({"zone": "container", "interfaces": ["podman0"], "hostAccess": False}))

    def test_a_port_the_person_opened_is_open_to_guests_and_boxes(self):
        rules = [{"port": 8080, "action": "accept"}, {"port": 53, "action": "drop"}, {"port": 9, "action": "accept", "enabled": False},
                 {"port": 10, "action": "accept", "direction": "outbound"}]
        text = firewall.render_guests(firewall.validate_policy({"customRules": rules}))
        for name in ("guests", "boxes"):
            ports = [r.strip() for r in chain(text, name) if re.search(r"dport \d+ accept$", r)]
            self.assertEqual(ports, ["meta l4proto tcp th dport 8080 accept"], name)
        self.assertNotIn("dport 22", text)  # remote login has its own switch, which is not an answer about guests

    def test_a_bridge_the_policy_names_is_a_guest_too(self):
        policy = firewall.validate_policy({"workloads": [{"zone": "incus", "interfaces": ["lab0"]}]})
        self.assertIn('"lab0"', next(r for r in chain(firewall.render_guests(policy)) if "jump guests" in r))
        self.assertIn('"lab0"', next(r for r in chain(firewall.render_ruleset(policy)) if '"guests"' in r))

    def test_only_our_old_default_is_changed_in_a_stored_policy(self):
        entry = {"interfaces": ["x0"], "lanAccess": False, "internetAccess": True}
        old = {"schemaVersion": 1, "enabled": True, "customRules": [{"port": 1}], "workloads": [
            {**entry, "zone": "android", "hostAccess": True}, {**entry, "zone": "container", "hostAccess": True}, {**entry, "zone": "incus", "hostAccess": False}]}
        with tempfile.TemporaryDirectory() as folder:
            path = pathlib.Path(folder, "policy.json")
            path.write_text(json.dumps(old))
            new = firewall.FirewallStore(path).get()
            self.assertEqual([w["hostAccess"] for w in new["workloads"]], [False, True, False])
            self.assertEqual([{**w, "hostAccess": 0} for w in new["workloads"]], [{**w, "hostAccess": 0} for w in old["workloads"]])
            self.assertEqual((new["customRules"], new["hostAccessReset"]), (old["customRules"], True))
            # What a person chooses from now on stays.
            chosen = firewall.validate_policy({"workloads": [{"zone": "android", "interfaces": ["waydroid0"], "hostAccess": True}]})
            path.write_text(json.dumps(chosen))
            self.assertEqual(firewall.FirewallStore(path).get(), chosen)
        self.assertFalse(firewall.current_policy({**old, "workloads": old["workloads"][1:]})["hostAccessReset"])

    def test_the_guest_rules_stay_when_the_firewall_is_off(self):
        ran = []
        with tempfile.TemporaryDirectory() as folder:
            place = pathlib.Path(folder)
            service = mock.Mock(run_command=lambda command, **_k: ran.append(pathlib.Path(command[-1]).read_text()))
            with mock.patch.multiple(firewall, RUNTIME=place, RULESET=place / "rules.nft", FORWARDING=place / "none", BOX_READY=place / "box/from"):
                off = {**firewall.default_policy(), "enabled": False}
                firewall.FirewallOperations(service, mock.Mock()).apply_record(off)
                self.assertEqual((place / "box/from").read_text(), f"{firewall.BOX_GROUPS_FROM}\n")
                self.assertEqual((place / "box/from").stat().st_mode & 0o777, 0o644)
                (place / "box/from").unlink()
                service.run_command = mock.Mock(side_effect=subprocess.CalledProcessError(1, "nft"))
                with self.assertRaises(subprocess.CalledProcessError):
                    firewall.FirewallOperations(service, mock.Mock()).apply_record(off)
                self.assertFalse((place / "box/from").exists(), "said only once the kernel has the rules")
        self.assertIn(f"table inet {firewall.GUEST_TABLE} {{", ran[-1])
        self.assertIn("destroy table inet appmage\n", ran[-1])
        self.assertNotIn("table inet appmage {", ran[-1])

    def test_the_network_program_of_boxes_needs_the_rules_and_a_number_they_cover(self):
        program = (ROOT / "mkosi.extra/usr/lib/appmage/box-network/pasta").read_text()
        with tempfile.TemporaryDirectory() as folder:
            rules, groups, users = (pathlib.Path(folder, name) for name in ("from", "gid_map", "uid_map"))
            script = pathlib.Path(folder, "pasta")
            script.write_text(program.replace(str(firewall.BOX_READY), str(rules)).replace("/proc/self/gid_map", str(groups)).replace("/proc/self/uid_map", str(users)).replace("exec /usr/bin/setpriv", "echo"))
            self.assertNotEqual(script.read_text().count(folder), 0)
            me = os.geteuid()
            users.write_text(f"{me} 1000 1\n")
            for covered, table, code in (
                    (None, "0 1000 1\n1 100000 65536\n", 1), ("", "0 1000 1\n1 100000 65536\n", 1),
                    (65536, "0 1000 1\n1 100000 65536\n", 0), (65536, "0 1000 1\n1 131072 65536\n", 0),
                    (65536, "0 1000 1\n1 5000 65536\n", 1), (65536, "0 1000 1\n", 1), (65536, "0 0 4294967295\n", 1)):
                rules.unlink(missing_ok=True)
                if covered is not None: rules.write_text(f"{covered}\n")
                groups.write_text(table)
                done = subprocess.run(["bash", str(script), "--netns", "x"], capture_output=True, text=True)
                self.assertEqual(done.returncode, code, (covered, table, done.stderr))
                self.assertEqual(done.stdout.strip(), "" if code else "--regid=1 --clear-groups -- /usr/bin/pasta --netns x")
            rules.write_text("65536\n"); groups.write_text("0 1000 1\n1 100000 65536\n")
            for table, code in ((f"{me} 65535 1\n", 0), (f"{me} 65536 1\n", 1), (f"{me} 0 1\n", 1), (f"{me + 1} 1000 1\n", 1)):
                users.write_text(table)
                self.assertEqual(subprocess.run(["bash", str(script)], capture_output=True).returncode, code, table)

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


# The computer: bridge "incusbr0" 10.9.0.1 with one guest behind it, network "lan0" 192.168.7.1, a resolver on 127.0.0.53.
GUESTS = r"""
set -e
ip link set lo up
unshare -n sleep 80 & guest=$!
trap 'kill $guest' EXIT
sleep 0.3
ip link add incusbr0 type bridge; ip link add v0 type veth peer name eth0 netns $guest
ip link set v0 master incusbr0 up; ip addr add 10.9.0.1/24 dev incusbr0; ip -6 addr add fd00:9::1/64 dev incusbr0 nodad; ip link set incusbr0 up
ip link add lan0 type dummy; ip addr add 192.168.7.1/24 dev lan0; ip -6 addr add fe80::9/64 dev lan0 nodad; ip link set lan0 up
nsenter -t $guest -n sh -c 'ip addr add 10.9.0.2/24 dev eth0; ip -6 addr add fd00:9::2/64 dev eth0 nodad; ip link set eth0 up; ip route add default via 10.9.0.1'
sleep 1
nft -f "$1"
python3 - "$guest" <<'PY'
import socket, struct, subprocess, sys
guest = ["nsenter", "-t", sys.argv[1], "-n"]
WHO = {"guest": guest, "box": ["setpriv", "--reuid=1000", "--regid=65536", "--clear-groups"], "person": ["setpriv", "--reuid=1000", "--regid=1000", "--clear-groups"],
       "host-container": ["setpriv", "--reuid=65536", "--regid=65536", "--clear-groups"]}
CODE = ("import socket,sys;k,h,p=sys.argv[1:];f,_,_,_,a=socket.getaddrinfo(h,int(p))[0];s=socket.socket(f,socket.SOCK_STREAM if k=='tcp' else socket.SOCK_DGRAM);"
        "s.settimeout(0.7);s.connect(a);s.send(b'x')")
def reach(who, kind, host, port=8088):
    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    s = socket.socket(family, socket.SOCK_STREAM if kind == "tcp" else socket.SOCK_DGRAM)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind(("", port)); s.settimeout(0.8)
    if host.startswith("224."):
        s.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, struct.pack("4s4s", socket.inet_aton(host), socket.inet_aton("192.168.7.1")))
    if kind == "tcp": s.listen()
    subprocess.run([*WHO[who], "python3", "-c", CODE, kind, host, str(port)], capture_output=True)
    try:
        s.accept() if kind == "tcp" else s.recv(1); return "open"
    except TimeoutError:
        return "closed"
    finally:
        s.close()
subprocess.run(["ip", "route", "add", "224.0.0.0/4", "dev", "lan0"], check=True)
for case in (("guest", "tcp", "10.9.0.1"), ("guest", "tcp", "192.168.7.1"), ("guest", "udp", "10.9.0.1"), ("guest", "tcp", "fd00:9::1"),
             ("box", "tcp", "127.0.0.1"), ("box", "tcp", "192.168.7.1"), ("box", "udp", "192.168.7.1"), ("box", "udp", "224.0.0.251"), ("box", "tcp", "fd00:9::1"), ("box", "tcp", "fe80::9%lan0"),
             ("person", "tcp", "127.0.0.1"), ("person", "tcp", "192.168.7.1"), ("host-container", "tcp", "127.0.0.1")):
    print(*case, reach(*case))
print("guest names", reach("guest", "udp", "10.9.0.1", 53))
print("box names", reach("box", "udp", "127.0.0.53", 53))
PY
"""

# This namespace is the computer; one peer is a container behind incusbr0, the other holds the outside addresses.
METADATA = r"""
set -e
ip link set lo up; echo 1 > /proc/sys/net/ipv4/ip_forward; echo 1 > /proc/sys/net/ipv6/conf/all/forwarding
unshare -n sleep 60 & guest=$!
unshare -n sleep 60 & outside=$!
trap 'kill $guest $outside $(jobs -p) 2>/dev/null || true' EXIT
sleep 0.3
ip link add incusbr0 type veth peer name eth0 netns $guest
ip link add up0 type veth peer name eth0 netns $outside
g() { nsenter -t $guest -n "$@"; }; o() { nsenter -t $outside -n "$@"; }
ip addr add 10.9.0.1/24 dev incusbr0; ip addr add fd09::1/64 dev incusbr0 nodad; ip link set incusbr0 up
ip addr add 203.0.113.1/24 dev up0; ip addr add fd13::1/64 dev up0 nodad; ip link set up0 up
g ip addr add 10.9.0.2/24 dev eth0; g ip addr add fd09::2/64 dev eth0 nodad; g ip link set eth0 up
g ip route add default via 10.9.0.1; g ip route add default via fd09::1
for a in 203.0.113.9/24 169.254.169.254/32; do o ip addr add $a dev eth0; done
for a in fd13::9/64 fd00:ec2::254/128; do o ip addr add $a dev eth0 nodad; done
o ip link set eth0 up; o ip route add 10.9.0.0/24 via 203.0.113.1; o ip route add fd09::/64 via fd13::1
ip route add 169.254.169.254 via 203.0.113.9; ip route add fd00:ec2::254 via fd13::9
serve() { exec >/dev/null 2>&1 python3 -c "
import socket,sys,threading
for p in map(int,sys.argv[1:]):
    s=socket.create_server(('::',p),family=socket.AF_INET6,dualstack_ipv6=True)
    threading.Thread(target=lambda s=s:[s.accept()[0].close() for _ in iter(int,1)]).start()
def answer(p):
    u=socket.socket(socket.AF_INET,socket.SOCK_DGRAM); u.bind(('169.254.169.254',p))   # the address that was asked
    while True: u.sendto(b'x',u.recvfrom(9)[1])
for p in (53,67,123) if '53' in sys.argv else (): threading.Thread(target=answer,args=(p,)).start()" "$@"; }
export -f serve
nsenter -t $outside -n bash -c "serve 80 53" & nsenter -t $guest -n bash -c "serve 8088" & serve 9000 &
sleep 1.5
nft -f "$1"
try() { local who=$1; shift; "$@" python3 -c "
import socket,sys
k,h,p,b=sys.argv[1:]; f=socket.AF_INET6 if ':' in h else socket.AF_INET
s=socket.socket(f,socket.SOCK_DGRAM if k=='udp' else socket.SOCK_STREAM); s.settimeout(1)
if b!='-': s.bind((b,0))
s.connect((h,int(p)))
if k=='udp': s.send(b'x'); s.recv(9)" $what 2>/dev/null && echo "$who $what open" || echo "$who $what closed"; }
for what in "tcp 203.0.113.9 80 -" "tcp 169.254.169.254 80 -" "tcp fd13::9 80 -" "tcp fd00:ec2::254 80 -" "tcp 169.254.169.254 53 -" "udp 169.254.169.254 53 -" "udp 169.254.169.254 67 -" "udp 169.254.169.254 123 -"; do try container g; try computer env; done
for what in "tcp 203.0.113.1 9000 169.254.169.254" "tcp 10.9.0.2 8088 169.254.169.254"; do try metadata o; done
"""


class KernelRules(unittest.TestCase):
    maxDiff = None

    def setUp(self):
        if not all(map(shutil.which, ("nft", "unshare", "nsenter", "ip"))) \
                or subprocess.run(["unshare", "-rn", "nft", "list", "ruleset"], capture_output=True).returncode:
            self.skipTest("no unprivileged network namespaces with nft here")

    def metadata_run(self, readers):
        """The namespace has one user, root. With other readers named, it stands for a person or a rootless container."""
        policy = firewall.validate_policy({"customRules": [
            {"port": 9000, "action": "accept"}, {"port": 80, "direction": "outbound", "action": "accept"}]})
        with mock.patch.object(firewall, "_metadata_readers", lambda: readers), \
                tempfile.NamedTemporaryFile("w", suffix=".nft") as rules:
            rules.write(firewall.render_ruleset(policy))
            rules.flush()
            result = subprocess.run(["unshare", "-rnm", "bash", "-c", METADATA, "test", rules.name],
                                    capture_output=True, text=True, timeout=90)
        self.assertEqual(result.returncode, 0, result.stderr)
        return dict(line.rsplit(" ", 1) for line in result.stdout.splitlines())

    def test_only_the_system_reaches_the_clouds_metadata(self):
        for readers, computer in (([0], "open"), ([12345], "closed")):
            with self.subTest(readers=readers):
                self.assertEqual(self.metadata_run(readers), {
                    "container tcp 203.0.113.9 80 -": "open", "computer tcp 203.0.113.9 80 -": "open",
                    "container tcp fd13::9 80 -": "open", "computer tcp fd13::9 80 -": "open",
                    "container tcp 169.254.169.254 80 -": "closed", "computer tcp 169.254.169.254 80 -": computer,
                    "container tcp fd00:ec2::254 80 -": "closed", "computer tcp fd00:ec2::254 80 -": computer,
                    # The name server at the same address, and the cloud's own question whether the computer is well.
                    "container tcp 169.254.169.254 53 -": "open", "computer tcp 169.254.169.254 53 -": "open",
                    "container udp 169.254.169.254 53 -": "open", "computer udp 169.254.169.254 53 -": "open",
                    # The time and the address from the network: read by accounts of the system that are not root.
                    "container udp 169.254.169.254 67 -": "closed", "computer udp 169.254.169.254 67 -": "open",
                    "container udp 169.254.169.254 123 -": "closed", "computer udp 169.254.169.254 123 -": "open",
                    "metadata tcp 203.0.113.1 9000 169.254.169.254": "open",
                    "metadata tcp 10.9.0.2 8088 169.254.169.254": "open"})

    def test_only_the_openings_are_reachable(self):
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

    def test_guests_and_boxes_do_not_reach_the_computer(self):
        """A guest behind a bridge and the network program of a Box, against a service on all addresses."""
        def run(policy, *tables):
            with tempfile.NamedTemporaryFile("w", suffix=".nft") as rules:
                rules.write("".join(table(policy) for table in tables))
                rules.flush()
                result = subprocess.run(["unshare", "--map-root-user", "--map-auto", "-nm", "bash", "-c", GUESTS, "test", rules.name],
                                        capture_output=True, text=True, timeout=90)
            self.assertEqual(result.returncode, 0, result.stderr)
            return dict(line.rsplit(" ", 1) for line in result.stdout.splitlines())
        if not all(map(shutil.which, ("nft", "unshare", "nsenter", "ip", "setpriv"))) \
                or subprocess.run(["unshare", "--map-root-user", "--map-auto", "-n", "nft", "list", "ruleset"], capture_output=True).returncode:
            self.skipTest("no unprivileged network namespaces with nft and subordinate numbers here")
        ways = {f"{who} {kind} {ip}": state for who, kind, ip, state in (
            ("guest", "tcp", "10.9.0.1", "closed"), ("guest", "tcp", "192.168.7.1", "closed"), ("guest", "udp", "10.9.0.1", "closed"),
            ("guest", "tcp", "fd00:9::1", "closed"), ("box", "tcp", "127.0.0.1", "closed"), ("box", "tcp", "192.168.7.1", "closed"),
            ("box", "udp", "192.168.7.1", "closed"), ("box", "udp", "224.0.0.251", "closed"), ("box", "tcp", "fd00:9::1", "closed"), ("box", "tcp", "fe80::9%lan0", "closed"),
            ("person", "tcp", "127.0.0.1", "open"), ("person", "tcp", "192.168.7.1", "open"), ("host-container", "tcp", "127.0.0.1", "open"))}
        always = {"guest names": "open", "box names": "open"}
        both = (firewall.render_guests, firewall.render_ruleset)
        self.assertEqual(run(firewall.default_policy(), *both), ways | always)
        self.assertEqual(run(firewall.default_policy(), firewall.render_guests), ways | always, "also with the firewall off")
        # The listeners are really there: without the guest rules every one of them answers.
        self.assertEqual(set(run(firewall.default_policy()).values()), {"open"})
        opened = run(firewall.validate_policy({"customRules": [{"port": 8088, "protocol": "both", "action": "accept"}]}), *both)
        self.assertEqual(set(opened.values()), {"open"})
        allowed = run(firewall.validate_policy({"workloads": [{"zone": "incus", "interfaces": ["incusbr0"], "hostAccess": True}]}), *both)
        self.assertEqual({k: v for k, v in allowed.items() if k.startswith("guest")}, {k: "open" for k in allowed if k.startswith("guest")})
        self.assertEqual({k: v for k, v in allowed.items() if k.startswith("box")}, {k: v for k, v in (ways | always).items() if k.startswith("box")})


if __name__ == "__main__":
    unittest.main()
