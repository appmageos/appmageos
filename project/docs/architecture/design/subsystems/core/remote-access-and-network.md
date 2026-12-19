---
title: Remote Access & Network
description: Specifications for the AppMage Supernet zero-trust mesh network and AppMage-native WebRTC remote desktop pipeline.
status: active
author: architecture-team
date: 2026-07-13
guide: architecture
version: 0.3.0
last_updated: 2026-12-14
maturity: concept
---

# Remote Access & Network

AppMageOS treats remote access as a core primitive, not an afterthought. The system is designed to allow multiple users to access their isolated desktops simultaneously from anywhere in the world, with zero open inbound firewall ports.

The remote access stack is built on three pillars:

1. **OSPortal agent control channel** — an outbound authenticated connection
   used to authorize and create remote sessions and relay WebRTC signaling.
2. **AppMage remote sessions** — local shadow sessions and per-user virtual Wayfire/AppMageOS sessions managed by the AppMageOS core through typed rootd operations.
3. **WebRTC + PipeWire media** — browser-native video, desktop audio, microphone, input, and clipboard channels using direct ICE paths or TURN without binding the OS to a compositor-specific remote desktop stack.
4. **AppMage Supernet** — the AppMage mesh, AppMage's own WireGuard mesh for
   private machine-to-machine networking; it is independent of remote desktop.

---

## 1. AppMage Supernet (the AppMage mesh)

The contract is the [mesh network specification](../../../specs/appmage-mesh-network.md);
this section is a summary.

### Overview

When a computer joins an AppMage Account (installer "Set up with a code",
signing in with **Join this computer**, `SupernetRpc.attachWithKey` or
cloud-init), Root1 turns the mesh on and `appmage-meshd` registers the
computer's own public keys over the machine agent link (spec §5.3). There is
no setup key. The coordinator gives it addresses (IPv4 from 100.64.0.0/10 and
an IPv6 ULA) and a name, and sends it a signed peer map holding only the nodes
of its own account. Leaving the account turns the mesh off; deleting, releasing
or reporting a machine lost revokes its node (spec §11.3).

No inbound firewall ports are opened on the machine's public network interface. All connectivity relies on:

- **Direct paths** found by meshd's NAT traversal (spec §6.2)
- **AppMage relays** (`appmage-edge`) when a direct path is impossible; the
  relay only forwards sealed WireGuard packets (spec §6.3)

### Tenant isolation

Isolation is by construction (spec §4): a node's peer map holds only nodes of
its own account, so a node of another account cannot complete a WireGuard
handshake with it. It does not depend on groups or ACL policies inside one
shared server, which is how the baseline VPN separated accounts before the
cutover (spec §2.2).

### Server side

The mesh coordinator lives in OSPortalAgentManager (nodes, addresses, peer
maps, policy, revocation); MageLink projects accounts and machines into it
(`MeshProjectionService`) and sends revocations through a durable outbox.
`appmage-edge` provides relay, STUN and TURN. Its TURN module replaces coturn
for every consumer, with no coturn fallback (spec §6.6, PAR-9, Q19); coturn is
torn down right after 0.3rc1 is published (P4-AC13).

### Zero Inbound Ports Contract

- `nftables` rules on the public interface drop all unsolicited inbound packets.
- `amesh0` accepts traffic only from peers in the signed map, and the layered
  mesh policy decides which ports each peer may reach (spec §4.4, §7.4).
- Remote session workers do not expose unauthenticated public listeners. Media is negotiated through OSPortalAgentManager signaling and WebRTC ICE; enterprise policy may force media through TURN. Supernet is not in this path.

---

## 2. Multi-User Remote Desktop

### Architecture

When a remote user requests access to a machine, OSPortal triggers the following sequence through the AgentConnectionService channel:

```
OSPortal (RemoteSessionRpc.requestSession)
  → NATS → OSPortalAgentManager (RemoteSessionManagerService)
    → NATS → AgentCommandDispatchService → AgentConnectionService on OS
      → RemoteSessionService.requestSession(...)
        → appmage-dbus-server RemoteSessionCreate(...)
          → local shadow OR virtual Wayfire/AppMageOS session
            → appmage-remote-sessiond WebRTC/PipeWire worker
              → Browser RTCPeerConnection
```

### Session Isolation

Each remote user gets a completely independent Linux session:

- **Separate Unix UID**: greetd initialises a new PAM session for each user. Different UIDs receive separate `XDG_RUNTIME_DIR` and user managers. Concurrent sessions of the same UID share those resources and require session-specific Wayland, D-Bus, and PipeWire endpoint names.
- **Separate Wayfire process**: Each virtual remote session is a distinct Wayfire process. One crash does not affect other sessions.
- **Separate media worker**: Each connected remote desktop has an `appmage-remote-sessiond` process for WebRTC, PipeWire, and input injection. A media crash disconnects one session only.
- **PipeWire audio isolation**: Because each user is a distinct Unix UID with their own PipeWire daemon instance, audio cannot leak between sessions.

Local shadow sessions intentionally share the already-visible local Wayfire
desktop, and therefore require explicit policy before remote input or clipboard
control is enabled.

### Dynamic Session Lifecycle

`RemoteSessionService` is the unprivileged Bun facade in the AppMageOS core. It
does not run as root and does not manipulate devices directly. Privileged
session lifecycle is delegated to typed `appmage-dbus-server` methods over system
D-Bus:

1. Validate OSPortal identity, subscription policy, and target local user.
2. Send a signed session descriptor to `appmage-dbus-server.RemoteSessionCreate`.
3. rootd creates or reuses a local shadow/virtual session and starts systemd
   units for Wayfire/AppMageOS shell and the media worker.
4. Browser and `appmage-remote-sessiond` exchange WebRTC SDP/ICE through
   OSPortalAgentManager.
5. Browser viewport changes update the `DisplayTarget`; virtual sessions resize
   their output from day one for mobile, tablet, desktop, and fullscreen.
6. Persistent sessions survive browser disconnect and reconnect without
   restarting Wayfire.

---

## 3. WebRTC + PipeWire Media Layer

`appmage-remote-sessiond` is a native per-session worker. It owns the realtime
data plane for one remote desktop session:

- PipeWire video capture from the local or virtual Wayfire output.
- PipeWire desktop audio capture from the session sink monitor.
- Browser microphone injection into a per-session virtual PipeWire source.
- WebRTC peer connection, codecs, congestion control, and NAT traversal.
- Pointer, keyboard, touch, and clipboard data channels.
- libei/EIS input injection where available, with scoped uinput fallback for
  AppMageOS-controlled images.

Video and audio compression are delegated to WebRTC codecs and browser/native
stacks. AppMageOS owns session orchestration, PipeWire routing, authorization,
display resizing, and integration with the desktop shell.

---

## 4. Adaptive Network Resilience

- **Heartbeat adaptive scaling**: The `AgentConnectionService` heartbeat interval scales from 30s (active sessions open) to 5 minutes (idle, no active remote sessions).
- **Metrics delta-only**: System metrics are included in heartbeat frames only when a value has changed by more than 5% since the last heartbeat, reducing payload size on stable machines.
- **Reconnect backoff**: If the persistent WebSocket to AgentManager is lost, reconnect attempts follow: 5s → 10s → 30s → 60s → 300s, then cap at 300s.
- **Mesh reconnect**: `appmage-meshd` handles roaming, re-handshakes and path changes itself and keeps the last-known-good map when the portal is unreachable (spec §13.4). The heartbeat carries its status object (spec §7.6).
