---
title: Firewall and Supernet Routing Policy
description: Atomic AppMage nftables policy, workload isolation and opt-in Supernet LAN/Internet routing.
guide: architecture
version: 0.1.0
last_updated: 2026-12-25
maturity: preview
---

# Firewall and Supernet Routing Policy

## Firewall ownership

AppMage owns only two dedicated nftables tables, `inet appmage` and
`inet appmage_guests`, and atomically replaces complete generations. It never flushes the ruleset or mutates tables
owned by Podman, Incus, Waydroid or other software. Dynamic sets come
from authoritative interface/network/workload inventory, not display names.

Inbound traffic is dropped unless a declared opening allows it (next section).
The computer's guests get the internet, the LAN, names and addresses; what they
reach on the computer itself is in "Guests of this computer". Administrators may
deny a guest Internet, LAN or host access, and open or close single ports.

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
| `bridge-addresses`, `bridge-names` | DHCP and DNS on bridges | addresses and names for guests |
| `guests` | the bridges of this computer's own guests | their own table decides (next section) |
| `remote-login` | the OpenSSH server's own ports | only while remote login is on; Root1 applies the firewall when the switch changes |

LLMNR is off (`resolved.conf.d/30-appmage-no-llmnr.conf`): any computer on the network could answer for a name
nobody else knows. Names on the local network come from the router's DNS and from mDNS (`.local`).

Loopback comes before everything: no rule of the person, inbound or outbound, applies to it. The desktop, the sign-in
screen and Settings talk to their server there, so such a rule could not be taken back.

Then the rules of the person: an inbound rule in Settings, Firewall opens
or closes a port before the table is read. A published port of a container is
bound to this computer only, unless opening it to the network was chosen when it
was made; reaching an open one from the network also needs such a rule. A virtual
machine has no published ports, only its own address. Studio's preview on another port than 47900 needs one too.

At boot the rules are in place before the network is up. A stored policy that
can't be read or applied is replaced by the default policy for that boot, never
by an open computer. Turning the firewall off in Settings removes the table,
the openings and the drop together; the mesh's own table and the table for
guests stay.

A new opening needs an entry in the table with its reason and a row here
(`tests/root1/test_firewall_inbound.py`). `scripts/check-network-listeners.py`
(build and `just sync`) fails on a program that listens on every address unless
its table names it with a reason.

### Guests of this computer

**A Box, a virtual machine and Android reach the internet and the network, but on
this computer only what they need: names, addresses and ping. Another service of
this computer answers them only when an administrator allows it.** Containers of
App Center and containers a person starts with Podman reach the computer unless
their switch is off; in 0.4 the firewall can't tell those two apart.

| Guest | Known by | Default for this computer's services | To allow it |
| --- | --- | --- | --- |
| Virtual machine, system container | bridge `incusbr*`, `virbr*` | closed | Settings, Firewall, Virtual Machines, or an opened port |
| Android | bridge `waydroid*` | closed | Settings, Firewall, Android Box, or an opened port |
| Linux or Windows Box, also while it installs a program | group number of its network program | closed | an opened port |
| Container | bridge `podman*`, `cni*`, or the person's own programs | open | its switch closes the bridges |

- **An opened port** is an inbound rule that allows it in Settings, Firewall. It
  opens the port to the network and to every guest. Remote login's own switch
  isn't one: it says nothing about guests.
- **The table is `inet appmage_guests`** (`render_guests` in `firewall.py`). In
  nftables a drop holds whatever another table accepts, so neither Incus nor
  Podman can widen it. It stays while the firewall is off.
- **It names no address and no interface that has to exist.** It matches bridge
  names by their beginning (those in the table above, and any interface that
  the policy names for a kind of guest) and "an address of this computer" (`fib daddr type
  local`), so a new guest, a network change, sleep and a restart of Incus need
  no new rules. It covers IPv4, IPv6, broadcast and multicast.
- **A Box has no bridge.** A program of the person's account (pasta) makes its
  connections. Podman starts it for Boxes through
  `/usr/lib/appmage/box-network/pasta`, which gives it one of the account's
  subordinate group numbers (65536 and above, never an account's or a service's
  own number). The firewall matches that number together with an account's
  number (up to 65535); the wrapper refuses any other. A container that uses this
  computer's network under a user of its own isn't matched.
- **No rules, no network.** The firewall writes
  `/run/appmage/box-network/groups-from` once the rules are in the kernel. The
  wrapper refuses without it. `startGuarded()` (`BoxNetwork.js`) lets Podman set
  the network up, reads the group number of the running network program, and
  only then starts the Box. A Box that already runs is checked the same way
  before it is used; one started outside Machines is refused, not ended.
- **Shared folders don't use the network** (bind mounts, virtiofs or 9p), so
  they are the same with or without access to this computer.
- **A policy from before schema 2** keeps every choice of the person. Only
  our earlier default for virtual machines and Android, which Settings stored
  with any change, is replaced by the present one. Administrators see one
  notice with a button that opens Settings, Firewall (`GuestAccessNotice.js`).

A new kind of guest needs its bridge in `GUEST_BRIDGES`, or a number of its own as
Boxes have, a row above and a case in `tests/root1/test_firewall_inbound.py`,
which sends real packets. `scripts/check-box-network.py` (build and `just sync`)
fails on Box code that starts a container or chooses a network any other way.

### A cloud's metadata

A cloud computer reads its settings, and sometimes keys, from a fixed address such as `169.254.169.254`. While the
firewall is on, no container and no virtual machine on this computer opens a connection to these addresses: the
forward chain drops it before anything else, whatever a workload policy, a route or an established connection says.
Programs of a person, and rootless containers, whose connections start as the person's, are refused too, before the
person's own outbound rules; only root and systemd's reader (`systemd-imds`) get an answer.

For programs of this computer the rule covers TCP only, over which metadata is served: the same address can also be the
network's time and DHCP server, and the system's own services for those do not run as root.

Two things stay open. Port 53, TCP and UDP, because at some clouds the same address is the name server. And answers to
a connection that comes from such an address, because a cloud asks from there whether the computer is well.

The addresses are listed in `CLOUD_METADATA` (`firewall.py`) and do not depend on which cloud was recognised.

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
