from __future__ import annotations
import pathlib,sys,tempfile,unittest
ROOT=pathlib.Path(__file__).resolve().parents[2];sys.path.insert(0,str(ROOT/"mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server.firewall import GUEST_BRIDGES,GUEST_CONTROL_PORTS,FirewallStore,default_policy,render_ruleset,validate_policy

class FirewallTests(unittest.TestCase):
    def test_android_rejects_unsolicited_forwarding_before_workload_or_gateway_accepts(self):
        for policy in [default_policy(),validate_policy({
                "workloads":[{"zone":"container","interfaces":["podman0"],"internetAccess":False}],
                "supernet":{"shareLan":True,"ingressInterface":"wt0","egressInterface":"eth0",
                            "peerSubnets":["100.64.0.0/24"],"lanSubnets":["192.168.1.0/24"]}})]:
            rules=render_ruleset(policy)
            forward=rules.split("chain forward {",1)[1].split("  }",1)[0]
            guard='oifname "waydroid0" drop'
            self.assertEqual(rules.count(guard),1)
            self.assertIn("ct state established,related accept\n    "+guard,forward)
            self.assertNotIn('iifname "waydroid0" drop',rules)

    def test_a_guests_debug_port_is_closed_to_programs_of_this_computer(self):
        output=lambda policy:render_ruleset(policy).split("chain output {",1)[1].split("  }",1)[0].splitlines()
        rule='    oifname "waydroid0" tcp dport 5555 drop comment "android-debug"'
        self.assertEqual(output(default_policy())[1:],[rule])
        for name,bridge,_proto,_port,reason in GUEST_CONTROL_PORTS:
            self.assertTrue(name and reason)
            self.assertTrue(any(bridge.startswith(guest.rstrip("*")) for guest in GUEST_BRIDGES),bridge)
        # A developer's own rule comes first; a switched-off one changes nothing.
        own={"direction":"outbound","protocol":"tcp","port":5555,"action":"accept"}
        self.assertEqual(output(validate_policy({"customRules":[own]}))[1:],["    tcp dport 5555 accept",rule])
        self.assertEqual(output(validate_policy({"customRules":[{**own,"enabled":False}]}))[1:],[rule])

    def test_interface_names_respect_linux_ifnamesiz(self):
        with self.assertRaisesRegex(ValueError,"interface"):
            validate_policy({"supernet":{"shareLan":True,"ingressInterface":"interface-name-too-long","egressInterface":"eth0","peerSubnets":["100.64.0.0/24"],"lanSubnets":["192.168.1.0/24"]}})
    def test_defaults_are_non_disruptive_and_gateway_modes_are_off(self):
        policy=default_policy();self.assertTrue(policy["enabled"]);self.assertEqual([],policy["workloads"])
        self.assertFalse(policy["supernet"]["shareLan"]);self.assertFalse(policy["supernet"]["exitGateway"])
        rules=render_ruleset(policy);self.assertIn("table inet appmage",rules);self.assertNotIn("flush ruleset",rules)
        self.assertNotIn("masquerade",rules);self.assertEqual(1,rules.count("destroy table inet appmage"))
    def test_typed_policy_rejects_route_overlap_and_implicit_interfaces(self):
        base={"supernet":{"shareLan":True,"exitGateway":False,"ingressInterface":"wt0","egressInterface":"eth0","peerSubnets":["100.64.0.0/24"],"lanSubnets":["100.64.0.128/25"]}}
        with self.assertRaisesRegex(ValueError,"overlap"):validate_policy(base)
        base["supernet"].update(peerSubnets=["100.64.0.0/24"],lanSubnets=["192.168.1.0/24"],ingressInterface=None)
        with self.assertRaisesRegex(ValueError,"interface"):validate_policy(base)
    def test_renderer_is_deterministic_and_scopes_workload_blocks(self):
        policy=validate_policy({"workloads":[{"zone":"container","interfaces":["podman1","podman0"],"hostAccess":False,"lanAccess":False,"internetAccess":True}]})
        first=render_ruleset(policy);second=render_ruleset(policy);self.assertEqual(first,second)
        self.assertIn('iifname { "podman0", "podman1" } fib daddr type local drop',first)
        self.assertIn("ip daddr @private4 drop",first);self.assertNotIn("flush ruleset",first)
    def test_supernet_lan_and_exit_render_only_explicit_routes(self):
        policy=validate_policy({"supernet":{"shareLan":True,"exitGateway":True,"ingressInterface":"wt0","egressInterface":"enp1s0","peerSubnets":["100.64.1.0/24"],"lanSubnets":["192.168.50.0/24"]}})
        rules=render_ruleset(policy);self.assertIn("192.168.50.0/24",rules);self.assertIn("100.64.1.0/24",rules)
        self.assertIn('oifname "enp1s0"',rules);self.assertIn("masquerade",rules)
    def test_policy_store_is_atomic_and_monotonic(self):
        with tempfile.TemporaryDirectory() as directory:
            store=FirewallStore(pathlib.Path(directory)/"policy.json");self.assertEqual(1,store.get()["generation"])
            updated=store.replace(validate_policy({}));self.assertEqual(2,updated["generation"]);self.assertEqual(updated,store.get())

if __name__=="__main__":unittest.main()
