"""Typed AppMage nftables policy and opt-in Supernet routing.

Only the dedicated ``inet appmage`` table is owned here. Callers never submit
nftables syntax, commands, paths, interface wildcards, or sysctl names.
"""
from __future__ import annotations

import ipaddress
import json
import os
import pathlib
import re
import subprocess
import tempfile
import threading
import time

import dbus


ROOT = pathlib.Path("/var/lib/appmage/firewall")
RUNTIME = pathlib.Path("/run/appmage/firewall")
POLICY = ROOT / "policy.json"
RULESET = RUNTIME / "appmage.nft"
FORWARDING = ROOT / "forwarding-before.json"
INTERFACE = re.compile(r"^[A-Za-z0-9_.:-]{1,15}$")
ZONES = {"container", "incus", "virtual-machine", "android", "supernet", "custom"}
PRIVATE4 = ("0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16", "224.0.0.0/4", "240.0.0.0/4")
PRIVATE6 = ("::/128", "::1/128", "fc00::/7", "fe80::/10", "ff00::/8")


# Everything the network may start a connection to: (name, nftables match, reason). The rest is dropped.
# A new entry needs its reason here and a line in firewall-and-supernet-routing-policy.md ("Openings").
EPHEMERAL = "32768-60999"
OPENINGS = (
    ("loopback", 'iifname "lo"', "programs of this computer"),
    ("control", "meta l4proto { icmp, ipv6-icmp, igmp }", "path MTU, IPv6 neighbour discovery and addresses, ping, multicast membership"),
    ("dhcp", "udp sport 67 udp dport 68", "the network's address answer"),
    ("dhcpv6", "ip6 saddr fe80::/10 udp sport 547 udp dport 546", "the network's IPv6 address answer"),
    ("mdns", "udp dport 5353", "printers, scanners and .local names (avahi)"),
    ("discovery-replies", f"ip saddr @private4 udp sport {{ 161, 427, 1900, 3289, 3702, 5353, 8610-8612 }} udp dport {EPHEMERAL}",
     "printers and scanners answer a broadcast from their own address, which connection tracking can't match"),
    ("discovery-replies-v6", f"ip6 saddr @private6 udp sport {{ 161, 427, 1900, 3702, 5353 }} udp dport {EPHEMERAL}", "the same over IPv6"),
    ("mesh-transport", "udp dport 41641", "encrypted mesh packets; WireGuard answers only known peers (meshd LISTEN_PORT)"),
    ("mesh", 'iifname "amesh0"', "the mesh's own table, inet appmage_mesh, decides; it denies until meshd sets its list"),
    ("studio-preview-v4", "ip saddr @private4 tcp dport 47900", "Studio's preview link for this network; it listens only while a person shares one"),
    ("guest-addresses", 'meta iifkind "bridge" udp dport { 53, 67, 547 }', "names and addresses for Boxes, containers and virtual machines"),
    ("guest-names", 'meta iifkind "bridge" tcp dport 53', "long name answers for the same"),
)
# Bridges of this computer's own guests. They are not the network: they reach the host unless a
# workload policy says hostAccess false.
GUEST_BRIDGES = ("podman*", "cni*", "incusbr*", "virbr*", "waydroid*")
# A guest's debug or control port, closed to every program of this computer: what a Linux Box or a
# container without its own bridge connects to also starts here. (name, bridge, protocol, port, reason).
# The person's own outbound rule for the port comes first, so a developer can open it.
GUEST_CONTROL_PORTS = (
    ("android-debug", "waydroid0", "tcp", 5555, "Android's debug bridge; the Android service itself never uses it"),
)
GUEST_ZONES = ("container", "incus", "virtual-machine", "android")
SSHD_UNITS = ("sshd.service", "sshd.socket")
SSHD_CONFIG = pathlib.Path("/etc/ssh")


def remote_login_ports(run=subprocess.run, config=SSHD_CONFIG):
    """The ports of the OpenSSH server when remote login is switched on, else none. Read from the unit
    files, so it works before the system bus is up."""
    def enabled(unit):
        return run(["/usr/bin/systemctl", "--root=/", "is-enabled", unit], capture_output=True, text=True,
                   timeout=15, check=False).stdout.strip() == "enabled"
    try:
        if not any(enabled(unit) for unit in SSHD_UNITS):
            return []
    except (OSError, subprocess.SubprocessError):
        return []
    ports = set()
    for path in [config / "sshd_config", *sorted((config / "sshd_config.d").glob("*.conf"))]:
        try:
            ports.update(int(p) for p in re.findall(r"^\s*Port[\s=]+(\d{1,5})\s*(?:#.*)?$", path.read_text(), re.M | re.I))
        except OSError:
            continue
    return sorted(p for p in ports if 1 <= p <= 65535) or [22]


def _now(): return int(time.time() * 1000)


def default_policy():
    return {"schemaVersion": 1, "generation": 1, "enabled": True,
            "workloads": [], "supernet": {"shareLan": False, "exitGateway": False,
            "ingressInterface": None, "egressInterface": None,
            "peerSubnets": [], "lanSubnets": []}, "customRules": [], "updatedAt": _now()}


def _network(value, *, host=False):
    try: network = ipaddress.ip_network(str(value), strict=True)
    except ValueError: raise ValueError("invalid network prefix")
    if network.is_unspecified or network.is_multicast or (not host and network.prefixlen == network.max_prefixlen):
        raise ValueError("unsafe network prefix")
    return network


def _interface(value, *, required=False):
    if value is None and not required:return None
    value=str(value or "")
    if not INTERFACE.fullmatch(value) or value=="lo":raise ValueError("invalid interface")
    return value


def validate_policy(payload, interface_exists=None):
    allowed={"enabled","workloads","supernet","customRules"}
    if not isinstance(payload,dict) or set(payload)-allowed:raise ValueError("unsupported firewall policy field")
    workloads=payload.get("workloads",[])
    if not isinstance(workloads,list) or len(workloads)>64:raise ValueError("invalid workload policy list")
    normalized=[];seen=set()
    for item in workloads:
        if not isinstance(item,dict) or set(item)-{"zone","interfaces","hostAccess","lanAccess","internetAccess"}:raise ValueError("invalid workload policy")
        zone=str(item.get("zone",""));interfaces=item.get("interfaces")
        if zone not in ZONES or not isinstance(interfaces,list) or not interfaces or len(interfaces)>32:raise ValueError("invalid workload zone")
        names=[]
        for name in interfaces:
            name=_interface(name,required=True)
            if name in seen:raise ValueError("interface belongs to multiple zones")
            seen.add(name);names.append(name)
        normalized.append({"zone":zone,"interfaces":sorted(names),"hostAccess":bool(item.get("hostAccess",True)),
            "lanAccess":bool(item.get("lanAccess",True)),"internetAccess":bool(item.get("internetAccess",True))})
    supernet=payload.get("supernet",{})
    if not isinstance(supernet,dict) or set(supernet)-{"shareLan","exitGateway","ingressInterface","egressInterface","peerSubnets","lanSubnets"}:raise ValueError("invalid Supernet policy")
    share,exit_gateway=bool(supernet.get("shareLan",False)),bool(supernet.get("exitGateway",False));routing=share or exit_gateway
    ingress=_interface(supernet.get("ingressInterface"),required=routing);egress=_interface(supernet.get("egressInterface"),required=routing)
    if routing and ingress==egress:raise ValueError("routing interfaces must differ")
    peers=supernet.get("peerSubnets",[]);lans=supernet.get("lanSubnets",[])
    if not isinstance(peers,list) or not isinstance(lans,list) or len(peers)>64 or len(lans)>64:raise ValueError("invalid Supernet routes")
    peer_networks=sorted({_network(value) for value in peers},key=lambda n:(n.version,int(n.network_address),n.prefixlen))
    lan_networks=sorted({_network(value) for value in lans},key=lambda n:(n.version,int(n.network_address),n.prefixlen))
    if routing and not peer_networks:raise ValueError("routing requires explicit peer subnets")
    if share and not lan_networks:raise ValueError("LAN sharing requires explicit LAN subnets")
    if any(left.overlaps(right) for left in peer_networks for right in lan_networks if left.version==right.version):raise ValueError("Supernet and LAN routes overlap")
    
    custom_rules=payload.get("customRules",[])
    normalized_custom=[]
    if isinstance(custom_rules, list):
        for r in custom_rules:
            if not isinstance(r, dict): continue
            rule_type = str(r.get("type", "port"))
            rule_dir = str(r.get("direction", "inbound"))
            rule_action = "drop" if str(r.get("action", "drop")).lower() == "drop" else "accept"
            rule_proto = str(r.get("protocol", "tcp")).lower()
            if rule_proto not in ("tcp", "udp", "both"): rule_proto = "tcp"
            rule_port = None
            if r.get("port") is not None:
                try:
                    p = int(r["port"])
                    if 1 <= p <= 65535: rule_port = p
                except (ValueError, TypeError): pass
            normalized_custom.append({
                "id": str(r.get("id") or f"rule-{len(normalized_custom)+1}"),
                "name": str(r.get("name") or "Custom Rule"),
                "type": rule_type,
                "direction": rule_dir,
                "protocol": rule_proto,
                "port": rule_port,
                "process": str(r.get("process") or ""),
                "action": rule_action,
                "enabled": bool(r.get("enabled", True))
            })

    now=_now();return {"schemaVersion":1,"generation":1,"enabled":bool(payload.get("enabled",True)),"workloads":normalized,
        "supernet":{"shareLan":share,"exitGateway":exit_gateway,"ingressInterface":ingress,"egressInterface":egress,
        "peerSubnets":[str(item) for item in peer_networks],"lanSubnets":[str(item) for item in lan_networks]},
        "customRules": normalized_custom,
        "updatedAt":now}


def _quoted(values):return ", ".join(f'"{value}"' for value in values)
def _elements(values):return ", ".join(values)


def render_ruleset(policy, login_ports=()):
    """Render a complete deterministic generation for only ``inet appmage``. Inbound is dropped unless
    the person's own rules, OPENINGS, remote login or a guest's bridge allows it."""
    lines=["destroy table inet appmage", "table inet appmage {",
        f"  set private4 {{ type ipv4_addr; flags interval; elements = {{ {_elements(PRIVATE4)} }} }}",
        f"  set private6 {{ type ipv6_addr; flags interval; elements = {{ {_elements(PRIVATE6)} }} }}",
        "  chain input { type filter hook input priority filter + 10; policy drop;", "    ct state invalid drop", "    ct state established,related accept"]
    
    # Custom inbound rules
    for cr in policy.get("customRules", []):
        if not cr.get("enabled") or cr.get("direction") != "inbound": continue
        port = cr.get("port")
        proto = cr.get("protocol", "tcp")
        action = cr.get("action", "drop")
        if port:
            if proto in ("tcp", "both"): lines.append(f"    tcp dport {port} {action}")
            if proto in ("udp", "both"): lines.append(f"    udp dport {port} {action}")

    for workload in policy["workloads"]:
        if not workload["hostAccess"]:
            names=f"{{ {_quoted(workload['interfaces'])} }}"
            lines.extend((f"    iifname {names} meta l4proto {{ tcp, udp }} th dport {{ 53, 67, 547 }} accept", f"    iifname {names} drop"))
        elif workload["zone"] in GUEST_ZONES:
            lines.append(f"    iifname {{ {_quoted(workload['interfaces'])} }} accept")
    lines.extend(f'    {match} accept comment "{name}"' for name, match, _reason in OPENINGS)
    lines.extend(f'    tcp dport {port} accept comment "remote-login"' for port in login_ports)
    lines.extend(f'    iifname "{name}" accept comment "guests"' for name in GUEST_BRIDGES)
    lines.append("  }")
    lines.extend(["  chain forward { type filter hook forward priority filter + 10; policy accept;", "    ct state invalid drop", "    ct state established,related accept"])
    # Waydroid owns its bridge and outbound NAT. Keep unsolicited routed
    # traffic out even when a broader workload or gateway rule permits LANs.
    # Interface-name matching also works before the first Android start.
    lines.append('    oifname "waydroid0" drop')
    for workload in policy["workloads"]:
        names=f"{{ {_quoted(workload['interfaces'])} }}";prefix=f"    iifname {names}"
        if not workload["hostAccess"]:lines.append(f"{prefix} fib daddr type local drop")
        if not workload["lanAccess"]:
            lines.extend((f"{prefix} ip daddr @private4 drop",f"{prefix} ip6 daddr @private6 drop"))
        if not workload["internetAccess"]:
            if workload["lanAccess"]:lines.extend((f"{prefix} ip daddr @private4 accept",f"{prefix} ip6 daddr @private6 accept"))
            lines.append(f"{prefix} drop")
    gateway=policy["supernet"]
    if gateway["shareLan"] or gateway["exitGateway"]:
        ingress=f'"{gateway["ingressInterface"]}"';egress=f'"{gateway["egressInterface"]}"'
        peer4=[item for item in gateway["peerSubnets"] if ":" not in item];peer6=[item for item in gateway["peerSubnets"] if ":" in item]
        lan4=[item for item in gateway["lanSubnets"] if ":" not in item];lan6=[item for item in gateway["lanSubnets"] if ":" in item]
        if gateway["shareLan"]:
            if peer4 and lan4:lines.append(f"    iifname {ingress} oifname {egress} ip saddr {{ {_elements(peer4)} }} ip daddr {{ {_elements(lan4)} }} accept")
            if peer6 and lan6:lines.append(f"    iifname {ingress} oifname {egress} ip6 saddr {{ {_elements(peer6)} }} ip6 daddr {{ {_elements(lan6)} }} accept")
        if gateway["exitGateway"]:
            if peer4:lines.extend((f"    iifname {ingress} ip saddr {{ {_elements(peer4)} }} ip daddr @private4 drop",f"    iifname {ingress} oifname {egress} ip saddr {{ {_elements(peer4)} }} accept"))
            if peer6:lines.extend((f"    iifname {ingress} ip6 saddr {{ {_elements(peer6)} }} ip6 daddr @private6 drop",f"    iifname {ingress} oifname {egress} ip6 saddr {{ {_elements(peer6)} }} accept"))
        if peer4:lines.append(f"    iifname {ingress} ip saddr {{ {_elements(peer4)} }} drop")
        if peer6:lines.append(f"    iifname {ingress} ip6 saddr {{ {_elements(peer6)} }} drop")
    lines.append("  }")
    
    # Output chain with custom outbound rules
    lines.append("  chain output { type filter hook output priority filter + 10; policy accept;")
    for cr in policy.get("customRules", []):
        if not cr.get("enabled") or cr.get("direction") != "outbound": continue
        port = cr.get("port")
        proto = cr.get("protocol", "tcp")
        action = cr.get("action", "drop")
        if port:
            if proto in ("tcp", "both"): lines.append(f"    tcp dport {port} {action}")
            if proto in ("udp", "both"): lines.append(f"    udp dport {port} {action}")
    lines.extend(f'    oifname "{bridge}" {proto} dport {port} drop comment "{name}"'
                 for name, bridge, proto, port, _reason in GUEST_CONTROL_PORTS)
    lines.append("  }")

    lines.append("  chain postrouting { type nat hook postrouting priority srcnat; policy accept;")
    if gateway["shareLan"] or gateway["exitGateway"]:
        egress=f'"{gateway["egressInterface"]}"';peer4=[item for item in gateway["peerSubnets"] if ":" not in item];peer6=[item for item in gateway["peerSubnets"] if ":" in item]
        if peer4:lines.append(f"    oifname {egress} ip saddr {{ {_elements(peer4)} }} masquerade")
        if peer6:lines.append(f"    oifname {egress} ip6 saddr {{ {_elements(peer6)} }} masquerade")
    lines.extend(("  }","}",""));return "\n".join(lines)


class FirewallStore:
    def __init__(self,path=POLICY):self.path=pathlib.Path(path);self.lock=threading.RLock()
    def write(self,record):
        self.path.parent.mkdir(parents=True,exist_ok=True,mode=0o700);fd,name=tempfile.mkstemp(prefix=".policy.",dir=self.path.parent)
        try:
            os.fchmod(fd,0o600)
            with os.fdopen(fd,"w",encoding="utf-8") as output:fd=-1;json.dump(record,output,separators=(",",":"),sort_keys=True);output.write("\n");output.flush();os.fsync(output.fileno())
            os.replace(name,self.path)
        finally:
            if fd>=0:os.close(fd)
            pathlib.Path(name).unlink(missing_ok=True)
    def get(self):
        try:return json.loads(self.path.read_text())
        except FileNotFoundError:
            record=default_policy();self.write(record);return record
    def replace(self,record):
        with self.lock:
            try:generation=int(self.get().get("generation",0))+1
            except Exception:generation=1
            record={**record,"generation":generation,"updatedAt":_now()};self.write(record);return record


class FirewallOperations:
    def __init__(self,service,store=None):self.service,self.store=service,store or FirewallStore()
    @staticmethod
    def _exists(name):return (pathlib.Path("/sys/class/net")/name).exists()
    def get(self,_sender):return json.dumps(self.store.get(),separators=(",",":"))
    def configure(self,payload_json,sender):
        try:record=validate_policy(json.loads(str(payload_json)),self._exists)
        except Exception as e:
            self.service.log.event("error","firewall.validate.failed",f"Firewall validation failed: {e}")
            raise dbus.exceptions.DBusException(f"Invalid firewall policy: {e}",name="org.appmage.Root1.Error.InvalidArgument")
        previous=self.store.get();record={**record,"generation":int(previous.get("generation",0))+1,"updatedAt":_now()}
        self.apply_record(record,previous);self.store.write(record)
        self.service.log.event("info","firewall.policy.applied","Firewall policy generation applied.",generation=record["generation"],actorUid=self.service.sender_uid(sender),supernetLan=record["supernet"]["shareLan"],supernetExit=record["supernet"]["exitGateway"])
        return json.dumps(record,separators=(",",":"))
    def apply(self,sender):
        record=self.store.get();self.apply_record(record,record);return json.dumps(record,separators=(",",":"))
    @staticmethod
    def _routing(record):
        gateway=record.get("supernet",{});return bool(record.get("enabled") and (gateway.get("shareLan") or gateway.get("exitGateway")))
    @staticmethod
    def _sysctl_paths():return [pathlib.Path("/proc/sys/net/ipv4/ip_forward"),pathlib.Path("/proc/sys/net/ipv6/conf/all/forwarding")]
    def _enable_forwarding(self):
        paths=[path for path in self._sysctl_paths() if path.exists()];before={str(path):path.read_text().strip() for path in paths}
        FORWARDING.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
        if not FORWARDING.exists():
            fd,name=tempfile.mkstemp(prefix=".forwarding.",dir=FORWARDING.parent)
            try:
                os.fchmod(fd,0o600)
                with os.fdopen(fd,"w",encoding="utf-8") as output:fd=-1;json.dump(before,output,sort_keys=True,separators=(",",":"));output.write("\n");output.flush();os.fsync(output.fileno())
                os.replace(name,FORWARDING)
            finally:
                if fd>=0:os.close(fd)
                pathlib.Path(name).unlink(missing_ok=True)
        try:
            for path in paths:path.write_text("1\n")
        except OSError:
            for path in paths:
                try:path.write_text(before[str(path)]+"\n")
                except OSError:pass
            raise
    def _restore_forwarding(self):
        if not FORWARDING.exists():return
        before=json.loads(FORWARDING.read_text())
        for raw,value in before.items():
            path=pathlib.Path(raw)
            if path in self._sysctl_paths() and path.exists() and value in {"0","1"}:path.write_text(value+"\n")
        FORWARDING.unlink()
    def apply_record(self,record,previous=None):
        RUNTIME.mkdir(parents=True,exist_ok=True,mode=0o700)
        routing=self._routing(record);previous=previous or default_policy()
        # Disabling routing restores the pre-AppMage forwarding values before
        # removing the forwarding policy, so there is never a permissive gap.
        if not routing:self._restore_forwarding()
        if not record.get("enabled"):
            try:self.service.run_command(["nft","list","table","inet","appmage"],timeout=15)
            except Exception:return
            rules="destroy table inet appmage\n"
        else:rules=render_ruleset(record,remote_login_ports())
        fd,name=tempfile.mkstemp(prefix=".rules.",dir=RUNTIME)
        try:
            os.fchmod(fd,0o600)
            with os.fdopen(fd,"w",encoding="utf-8") as output:fd=-1;output.write(rules);output.flush();os.fsync(output.fileno())
            self.service.run_command(["nft","--check","--file",name],timeout=30)
            self.service.run_command(["nft","--file",name],timeout=30)
            if routing:
                try:self._enable_forwarding()
                except Exception:
                    # nft application is atomic. Restore the last persisted
                    # generation if forwarding ownership cannot be acquired.
                    rollback=render_ruleset(previous,remote_login_ports()) if previous.get("enabled") else "destroy table inet appmage\n"
                    with open(name,"w",encoding="utf-8") as output:output.write(rollback)
                    self.service.run_command(["nft","--file",name],timeout=30)
                    raise
            os.replace(name,RULESET)
        finally:
            if fd>=0:os.close(fd)
            pathlib.Path(name).unlink(missing_ok=True)
