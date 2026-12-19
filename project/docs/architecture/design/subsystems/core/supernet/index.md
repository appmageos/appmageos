---
title: AppMage Supernet Overview
description: What the Supernet (the AppMage mesh) is, why it exists, and how its components fit together.
status: active
author: architecture-team
date: 2026-07-13
guide: architecture
version: 0.3.0
last_updated: 2026-12-19
maturity: preview
---

# AppMage Supernet

## What Is the Supernet?

The Supernet is the **AppMage mesh**: AppMage's own zero-trust WireGuard mesh
between the computers of one account. Its full contract (isolation, control
plane, data plane, status, revocation, phases) is the
[mesh network specification](../../../../specs/appmage-mesh-network.md); this
page is only the map.

- **Isolation by construction**: a computer's peer map holds only nodes of its
  own account, signed by the portal, so a computer of another account cannot
  complete a WireGuard handshake with it (spec §4). Isolation does not rest on
  groups or ACL policies in a shared server.
- **Zero inbound ports**: computers connect outbound; NAT traversal tries a
  direct path first and falls back to an AppMage relay, still end-to-end
  encrypted (spec §6.2, §6.3).
- **No setup keys**: a computer registers its own public keys over the machine
  agent link when it joins the account (spec §5.3).
- **Last-known-good**: when the portal is unreachable, computers keep their
  last signed map and policy (spec §13.4).

## Component Map

```
┌──────────────────────────────────────────────────────────┐
│                   OSPortal control plane                  │
│                                                           │
│  ┌──────────────────────┐   ┌──────────────────────────┐ │
│  │ Mesh coordinator     │   │ OSPortalAgentManager     │ │
│  │ (nodes, addresses,   │   │ (agent WSS pool, WebRTC  │ │
│  │  signed peer maps,   │◄──┤  signaling relay; carries│ │
│  │  policy, revocation) │   │  mesh-* frames)          │ │
│  └──────────────────────┘   └─────────────┬────────────┘ │
│  appmage-edge: relay, STUN                │ outbound WSS │
└───────────────────────────────────────────│──────────────┘
                                            │
┌───────────────────────────────────────────│──────────────┐
│                AppMageOS machine          ▼              │
│  ┌──────────────────────┐   ┌──────────────────────────┐ │
│  │ appmage-meshd        │   │ machine agent            │ │
│  │ (amesh0, kernel      │◄──┤ (heartbeat carries the   │ │
│  │  WireGuard, status   │   │  §7.6 status object)     │ │
│  │  socket)             │   └──────────────────────────┘ │
│  └──────────────────────┘                                │
│  ┌──────────────────────┐   ┌──────────────────────────┐ │
│  │ Wayfire/AppMageOS    │   │ appmage-remote-sessiond  │ │
│  │ sessions             │   │ WebRTC/PipeWire worker   │ │
│  └──────────────────────┘   └──────────────────────────┘ │
└──────────────────────────────────────────────────────────┘
```

On the computer, `OSSupernet` and `MeshRpc` read meshd's status socket and
return the status object of spec §7.6. Settings (the **Mesh** page and the
*Private network* card), Quick Settings and the portal's machine and Plan
pages show that object. `os-cfg mesh …` and the Assistant's `os mesh …` are
one `CliGroup` definition.

Remote desktop is not a Supernet feature. The machine agent makes an outbound
connection to OSPortalAgentManager, which relays WebRTC signaling; browser and
worker media then use direct ICE paths or TURN. Remote desktop inside an
account moves onto the mesh later (spec §6.7).

## Optional routed access

An enrolled node is not a router by default. Administrators may separately
enable two explicit policies: sharing selected networks reachable by the
AppMage node with selected peers, and advertising the node as an Internet exit
gateway for selected peers. Both are off by default; neither is implied by
enrollment, and enabling one does not enable the other. 0.3rc1 has neither
option in Settings; `mesh.routes` adds them in rc2 (mesh spec P4-AC12).

Root1 reconciles the local forwarding/NAT policy; `mesh.routes` (spec §12.7)
distributes approved routes in the peer map. Route conflicts, platform
restrictions, uplink loss or firewall failure suspend advertisement safely.
The complete contract and test matrix are in
[[firewall-and-supernet-routing-policy]].

## Why our own mesh

Self-hosted editions of the common mesh VPNs offer no tenant isolation:
account separation rests on groups and ACL policies inside one shared account,
where one wrong policy could cross it (spec §2.1, §2.2). The survey of options
(kernel WireGuard, boringtun, Tailscale/Headscale, Nebula, innernet and
others), with licences checked in 2026-12, is in spec §2 and §3. For the
record (spec §2.4): Tailscale's Linux client and its relay server are BSD-3
open source; only some platform GUIs are closed.

## Key Documents

- [AppMage mesh network specification](../../../../specs/appmage-mesh-network.md): the contract
- [Agent Connection Protocol](./agent-connection-protocol.md): WebSocket frame protocol between AppMageOS and OSPortalAgentManager
- [Remote Desktop Architecture](./remote-desktop-architecture.md): AppMage-native WebRTC/PipeWire local shadow and multi-user virtual desktop sessions
- [OSPortal Enrollment](../../provisioning/installation-and-cloud-init.md#section-15-osportal-enrollment-integration): installer auto-provisioning and manual Settings panel attachment flows
- [[firewall-and-supernet-routing-policy]]: host/workload isolation and the two default-off routed-access modes
