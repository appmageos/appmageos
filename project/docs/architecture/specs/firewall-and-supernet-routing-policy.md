---
title: Firewall and Supernet Routing Policy
description: Atomic AppMage nftables policy, workload isolation and opt-in Supernet LAN/Internet routing.
guide: architecture
version: 0.1.0
last_updated: 2026-12-23
maturity: preview
---

# Firewall and Supernet Routing Policy

## Firewall ownership

AppMage owns only a dedicated `inet appmage` nftables table and atomically
replaces complete generations. It never flushes the ruleset or mutates tables
owned by Podman, Incus, Waydroid or other software. Dynamic sets come
from authoritative interface/network/workload inventory, not display names.

Inbound traffic is dropped unless a declared opening allows it (next section).
The default policy keeps the computer's guests (Podman, Incus, virtual machines,
Android) working. Administrators may deny a guest Internet, LAN or host access,
and open or close single ports.

The implemented root-owned `appmage-firewall.service` applies the last valid
generation at boot. Settings reaches it through `FirewallRpc`, an app-bound
`firewall.manage` elevation token, the per-user session agent, Root1 caller
verification and `org.appmage.firewall.manage` polkit authorization. The API
accepts only typed zones, interfaces and CIDR prefixes; nft syntax is never an
RPC input. It validates with `nft --check` and replaces the complete AppMage
table in one `nft --file` transaction.

## Inbound

**Inbound traffic is dropped unless a declared opening allows it. A service that
listens on the network asks Root1 for an opening; it never relies on being the
only thing bound to a port.** Answers to connections this computer started are
always accepted, so browsing, calls, updates and remote desktop need no opening.

The openings are one table, `OPENINGS` in `appmage_dbus_server/firewall.py`:

| Opening | What | Why |
| --- | --- | --- |
| `loopback` | everything on `lo` | programs of this computer |
| `control` | ICMP, ICMPv6, IGMP | path MTU, IPv6 neighbours and addresses, ping, multicast |
| `dhcp`, `dhcpv6` | UDP 67 to 68; UDP 547 to 546 from the link | the network's address answer |
| `mdns` | UDP 5353 | printers, scanners, `.local` names |
| `discovery-replies`, `discovery-replies-v6` | UDP from the discovery ports (SNMP, SLP, SSDP, WS-Discovery, mDNS, scanner vendors) of a local address to a temporary port | a device answers a broadcast from its own address, which connection tracking can't match |
| `mesh-transport` | UDP 41641 | encrypted mesh packets; only known peers get an answer |
| `mesh` | everything on `amesh0` | the mesh's own table decides there; it denies all until the mesh service sets its list |
| `studio-preview-v4` | TCP 47900 from local addresses | Studio's preview link for this network, which listens only while someone shares one |
| `guest-addresses`, `guest-names` | DHCP and DNS on bridges | addresses and names for guests |
| `guests` | the bridges of this computer's own guests | guests reach the host unless their policy says no |
| `remote-login` | the OpenSSH server's own ports | only while remote login is on; Root1 applies the firewall when the switch changes |

LLMNR is off (`resolved.conf.d/30-appmage-no-llmnr.conf`): any computer on the network could answer for a name
nobody else knows. Names on the local network come from the router's DNS and from mDNS (`.local`).

The rules of the person come first: an inbound rule in Settings, Firewall opens
or closes a port before the table is read. A published port of a virtual machine
or container is reachable from this computer; reaching it from the network needs
such a rule. Studio's preview on another port than 47900 needs one too.

At boot the rules are in place before the network is up. A stored policy that
can't be read or applied is replaced by the default policy for that boot, never
by an open computer. Turning the firewall off in Settings removes the table,
the openings and the drop together; the mesh's own table stays.

A new opening needs an entry in the table with its reason and a row here
(`tests/root1/test_firewall_inbound.py`). `scripts/check-network-listeners.py`
(build and `just sync`) fails on a program that listens on every address unless
its table names it with a reason.

### Android Box forwarding

With the managed firewall enabled, the forward chain accepts established and related replies before dropping other forwarded packets bound for the [Android bridge](https://github.com/waydroid/waydroid/blob/main/data/scripts/waydroid-net.sh) (`waydroid0`). This guard precedes workload and Supernet route allowances. Matching the interface name lets the policy load before Android starts. It leaves other bridges and the runtime's outbound NAT untouched. Host-originated connections and Android access to the host traverse other chains; the output chain drops those to Android's debug port ([Container and virtualization support](container-and-virtualization-support.md), "A Box's own ports"). This guard does not implement a per-Box offline switch.

## Supernet routing modes

**0.3rc1 ships without these options** (mesh spec P4-AC12).
The Firewall panel no longer shows them or a Supernet workload zone, nothing in
it names the baseline VPN's `wt0`, and a save sends both off. `FirewallRpc` and
Root1 still accept the `supernet` policy fields unchanged. `mesh.routes`
(mesh spec PAR-4, §12.7) brings both options back in rc2 on the mesh interface
`amesh0`; the contract below describes that design.

Two independent administrator options are off by default:

1. **Share local network with Supernet**: selected Supernet peers/groups may
   route through this AppMage node to explicitly selected local subnets.
2. **Use this node as a Supernet Internet gateway**: selected peers/groups may
   use the node as an exit gateway with forwarding and NAT/masquerade.

Enabling either requires platform forwarding/nftables capability, a connected
Supernet, non-overlapping routes, policy authorization and explicit ingress/
egress interfaces. Enabling LAN sharing does not imply Internet exit, and vice
versa. Peer eligibility is controlled by the mesh policy
([appmage-mesh-network](appmage-mesh-network.md) §4.4, `mesh.routes` §12.7)
as well as the node firewall. Gateway disable atomically removes forwarding/NAT state and
withdraws routes. No gateway mode is enabled by enrollment alone.

Root1 owns local forwarding, NAT and restoration of the machine's prior
IPv4/IPv6 forwarding values. Supernet route eligibility/advertisement remains
an independently authenticated mesh/OSPortal control-plane responsibility;
local firewall policy can never grant an otherwise-ineligible peer access.

The gateway reports traffic, health and blocked flows without logging payloads
or sensitive destinations by default. Metered uplinks, captive portal,
upstream loss and route conflicts degrade or suspend advertisement safely.

## Test boundaries

- Unit: typed policy validation, zone graph, route overlap, set generation and
  deterministic nftables rendering.
- Namespace integration: host, container, Incus, VM, Waydroid and Supernet
  peers verify allowed and denied matrices for IPv4 and IPv6.
- Gateway: both options default off; LAN-only cannot reach Internet; exit-only
  cannot reach private LAN; authorized combined mode supports forwarding,
  DNS and return traffic.
- Coexistence: foreign nftables tables and subsystem networking remain byte
  unchanged across apply, rollback and disable.
- Live VM: a disposable ingress interface enabled combined LAN/exit policy,
  forwarding and masquerade; disable restored forwarding to its prior value,
  and an unrelated sentinel nftables table survived both generations.
- Failure: invalid generation, nft error, interface churn, route collision,
  Supernet disconnect and daemon crash retain/restore the last valid policy.
- Security/resource: no direct Root1 access, no forwarding to host management
  endpoints, bounded counters/logging and an explicit local recovery path.
