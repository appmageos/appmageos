---
title: Firewall and Supernet Routing Policy
description: Atomic AppMage nftables policy, workload isolation and opt-in Supernet LAN/Internet routing.
guide: architecture
version: 0.1.0
last_updated: 2026-12-15
maturity: preview
---

# Firewall and Supernet Routing Policy

## Firewall ownership

AppMage owns only a dedicated `inet appmage` nftables table and atomically
replaces complete generations. It never flushes the ruleset or mutates tables
owned by Podman, Incus, Waydroid or other software. Dynamic sets come
from authoritative interface/network/workload inventory, not display names.

Default policy preserves DHCP, DNS, IPv6 control traffic and declared
Podman/Incus/VM/Waydroid/Supernet flows while denying unintended reachability
to host management services and between workload zones. Administrators may
deny Internet/LAN/host access or allow declared destinations and ports.

The implemented root-owned `appmage-firewall.service` applies the last valid
generation at boot. Settings reaches it through `FirewallRpc`, an app-bound
`firewall.manage` elevation token, the per-user session agent, Root1 caller
verification and `org.appmage.firewall.manage` polkit authorization. The API
accepts only typed zones, interfaces and CIDR prefixes; nft syntax is never an
RPC input. It validates with `nft --check` and replaces the complete AppMage
table in one `nft --file` transaction.

### Android Box forwarding

With the managed firewall enabled, the forward chain accepts established and related replies before dropping other forwarded packets bound for the [Android bridge](https://github.com/waydroid/waydroid/blob/main/data/scripts/waydroid-net.sh) (`waydroid0`). This guard precedes workload and Supernet route allowances. Matching the interface name lets the policy load before Android starts. It leaves other bridges and the runtime's outbound NAT untouched. Host-originated connections and Android access to the host traverse other chains. This guard does not implement a per-Box offline switch.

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
