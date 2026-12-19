---
title: Agent Connection Protocol
description: Complete WebSocket frame protocol specification between AgentConnectionService (AppMageOS) and OSPortalAgentManager.
status: active
author: architecture-team
date: 2026-07-12
guide: architecture
version: 0.3.0
last_updated: 2026-12-19
maturity: concept
---

# Agent Connection Protocol

## Overview

Every enrolled AppMageOS machine runs `AgentConnectionService` (inside `system-ui-server`), which maintains a **persistent outbound WebSocket connection** to `OSPortalAgentManager`. This connection is the control channel for:

- Agent registration and authentication
- Health telemetry (heartbeats)
- Command delivery (user sync, config updates, remote session management)
- Async result reporting

The connection is **outbound-only** from the machine's perspective and uses the
configured public or private AgentManager URL. It is the initial management path
that can set up, retry, or disable Supernet, but it is not itself proof that
Supernet is connected. No inbound ports are required on the machine.

## Connection Lifecycle

```
AgentConnectionService starts
  │
  ├─ Load agent JWT from /var/lib/appmage/agent-token
  ├─ Load agent config from /var/lib/appmage/agent-config.json
  │    { agentManagerUrl: "wss://os.appmage.online", machineId, subscriptionId }
  │
  └─ Connect: wss://os.appmage.online/agent/connect   (public internet)
       │
       ├─ Send: hello frame (auth)
       ├─ Receive: hello-ack (session confirmed)
       │
       └─ Enter main loop:
             ├─ Every 30s (or on metric change >5%): send heartbeat
             ├─ On receive command: dispatch → handler → send result
             ├─ On create-remote-session: start/reuse AppMage remote session
             └─ On disconnect: exponential backoff reconnect
```

---

## Frame Format

All frames are JSON objects sent as WebSocket text messages.

Every frame has a `type` field. Additional fields depend on the type.

---

## Frame Types

### `hello` (agent → manager)

Sent immediately after WebSocket connection is established.

```json
{
  "type": "hello",
  "agentToken": "<JWT signed by OSPortal>",
  "machineId": "<uuid>",
  "subscriptionId": "<uuid>",
  "version": "1.0",
  "agentBuildDate": "2026-07-02"
}
```

**JWT claims:**
```json
{
  "sub": "<machineId>",
  "subscriptionId": "<uuid>",
  "iss": "osportal",
  "iat": 1234567890,
  "exp": 1234567890
}
```

The JWT is issued by OSPortal during enrollment (config fetch response) and refreshed by OSPortalAgentManager 7 days before expiry via a `token-refresh` command frame.

---

### `hello-ack` (manager → agent)

Sent by manager after validating the `hello` frame.

```json
{
  "type": "hello-ack",
  "sessionId": "<uuid>",
  "serverTime": 1719922000000,
  "heartbeatIntervalMs": 30000
}
```

If auth fails, the manager sends a `hello-nack` and closes the connection:
```json
{ "type": "hello-nack", "reason": "invalid-token" | "token-expired" | "machine-not-found" }
```

---

### `heartbeat` (agent → manager)

Sent every `heartbeatIntervalMs` milliseconds, or when any metric changes by more than 5%.

```json
{
  "type": "heartbeat",
  "ts": 1719922030000,
  "metrics": {
    "cpuPercent": 12.4,
    "ramUsedMb": 3200,
    "ramTotalMb": 16384,
    "diskUsedGb": 45.2,
    "diskTotalGb": 256.0,
    "loadAvg1m": 0.85
  },
  "supernet": {
    "ok": true, "enabled": true, "state": "connected", "label": "Connected",
    "name": "studio-pc.samantha", "dnsName": "studio-pc.samantha.mesh.appmage.online",
    "addresses": ["100.83.12.7/32", "fd9d:f7b6:ba59::5c1:9e02/128"],
    "peersOnline": 3, "peerCount": 4, "paths": { "direct": 2, "relayed": 1, "peerRelay": 0 },
    "policy": { "version": 12, "applied": true }, "lkg": false, "error": null
  },
  "remoteSessions": [
    { "sessionId": "<uuid>", "port": 3389, "username": "alice", "startedAt": 1719922000000 },
    { "sessionId": "<uuid>", "port": 3390, "username": "bob",   "startedAt": 1719922010000 }
  ],
  "agentVersion": "1.0"
}
```

The manager does not send an ack for heartbeats. It updates the machine's `lastSeen` and `metrics` in OSPortal's `MachineRegistryService` via NATS.

---

### `command` (manager → agent)

Sent by the manager to trigger an action on the machine.

```json
{
  "type": "cmd",
  "commandId": "<uuid>",
  "cmd": "<command-name>",
  "payload": { ... }
}
```

The agent always responds with a `cmd-result` frame (success or error) referencing the same `commandId`.

#### Command Catalogue

Only these commands have a handler on the machine
(`AgentConnectionService._executeCommand`). Any other `cmd` is answered with
`Unknown command`. The machine agent (`machine-agent/main.js`,
`REMOTE_COMMANDS`) accepts every command below except the two Supernet ones,
which only a per-user session agent handles. Machine configuration and users
have no command on this channel: they move to fleet sync, a separate
design for machine groups.

| `cmd` | Payload | Effect |
|---|---|---|
| `get-status` | `{}` | Returns machine id, metrics, link state, Supernet status and live remote sessions |
| `create-remote-session` | `{ sessionId, mode, agentManagerUrl, vmName, username, displayTarget, audio, policy, signalingToken, turnServer }` | `RemoteSessionService.requestSession(...)` |
| `remote-session-signal` | `{ sessionId, signal }` | `RemoteSessionService.handleSignal(...)` |
| `resize-remote-session` | `{ sessionId, displayTarget }` | `RemoteSessionService.resizeSession(...)` |
| `reconnect-remote-session` | `{ sessionId, signalingToken, rejoin }` | `RemoteSessionService.reconnectSession(...)` |
| `close-remote-session` | `{ sessionId }` | `RemoteSessionService.closeSession(...)` |
| `execute-job` | `{ jobId, operation, payload }` | `CommandExecutionService.executeJob(...)` (typed jobs from `RemoteJobService`) |
| `device-revoked` | `{ notice }` | Portal-signed device revocation, applied by each session's `DeviceTrustService` |
| `de-enroll-machine` | `{}` | Closes remote sessions and removes this machine's enrolment |

## Enrollment and Disable Semantics

OSPortal enrollment writes the machine config/token and starts the outbound
agent connection; Root1 turns the mesh on, and meshd registers over that
connection (mesh spec §5.3). The machine remains eligible for WebRTC remote
desktop while the agent connection is online even if the mesh is not up.

The heartbeat's `supernet` field is the mesh status object of mesh spec §7.6,
without `raw`; when meshd cannot be read it is
`{ "ok": false, "code": "MESH_UNAVAILABLE", "error": "…" }`. The portal keeps a
bounded copy on the machine record. There are no commands for turning the mesh
on or off through the agent channel; on/off is `MeshRpc.setEnabled`, an
administrator action on the computer.

Disabling the AppMage Account from Settings calls `SupernetRpc.detach`, which:

- removes `/var/lib/appmage/agent-config.json` and `/var/lib/appmage/agent-token`
  through Root1 (`remote-agent-clear`), which also turns the mesh off;
- disconnects the AgentManager WebSocket.

Turning only the mesh off leaves the agent config/token intact, so OSPortal can
still deliver policy and remote-session commands. WebRTC remote desktop
continues to work while the agent connection is online.

`AgentConnectionService` runs only in user session runtimes with UID >= 1000.
System UID 0 and greeter runtimes explicitly skip the OSPortal WebSocket to avoid
duplicate heartbeats for the same machine token.

---

### `cmd-result` (agent → manager)

Response to any `command` frame.

**Success:**
```json
{
  "type": "cmd-result",
  "commandId": "<uuid>",
  "ok": true,
  "payload": { ... }
}
```

**Failure:**
```json
{
  "type": "cmd-result",
  "commandId": "<uuid>",
  "ok": false,
  "error": "short-error-code",
  "message": "Human-readable description"
}
```

---

## Device Channel

An end-to-end encrypted channel between a MageLink device and **one person's user session**
on the machine. The Assistant (chat, approvals) rides it; later the connector.
The portal, the agent manager and the machine agent see ciphertext only.

**Direct first (2026-12-08).** The agent manager relays only the handshake
and the WebRTC signaling. The records then go peer to peer on an `RTCDataChannel` (ICE with
STUN; the portal's TURN, the mesh edge's TURN module, is only ICE's fallback). The relay carries records only when
WebRTC cannot connect at all. Voice is planned as an audio track on the same peer
connection.

### Who is who

```
device ──WSS /device/channel/<channelId>?token=…──► OSPortalAgentManager ──agent WS──► machine agent
   ▲                                                 (DeviceChannelRelayService)        (AgentConnectionService)
   │                                                                                         │ unix socket
   │                                                                                         ▼
   │                                     /run/appmage/sessions/<uid>/device-channel.sock  RemoteAssistantBridge
   │                                                                                      (user session, crypto end)
   │                                                                                         │ JSON lines
   └──────────────── RTCDataChannel "appmage-assistant" (DTLS/SCTP, ICE) ─────────────► device-rtc-peer.py
                                                                                          (GStreamer webrtcbin)
```

1. The device asks OSPortal (`DeviceChannelRpc.openAssistantChannel {machineId, deviceId,
   devicePublicKey, presencePublicKey, ticket?}`). OSPortal checks machine access and the
   person's local user (`UserSyncService.authorizeRemoteTarget`), and publishes
   `osportal.device-channel.request`. A signed-in MageLink passes its device ticket
   (`DeviceRpc.issueTicket`). The web build passes the device id of this browser's registered
   device (`DeviceRpc.registerBrowser`, a WebCrypto key it cannot export) and OSPortal signs a
   browser ticket: capability `assistant` only and `presencePublicKey: null`. The machine checks
   it like any ticket, and with no presence key the device may chat but never approve a step or
   widen the run mode (the `ready` record says `approvals: false`; the page's own presence key
   in `hello` is ignored). Any other device id from a portal web session (the device-channel test
   page's throwaway keys) gets a development stand-in ticket (`stub: true`), which a machine
   accepts only with `APPMAGE_DEVICE_CHANNEL_DEV_TICKETS=1` and reports as
   `ticketVerified: false`. Until 2026-12-16 the web build sent no device id of its own, so it
   always got the stand-in and every machine without development tickets refused the chat.
2. The agent manager answers `{channelId, token, agentManagerUrl, path, iceServers}`. The
   token is opaque, single use, valid 120 s, and bound to `{channelId, machineId,
   subscriptionId, localUser}`. `iceServers` is STUN plus TURN with short-lived HMAC
   credentials (`createTurnCredentials`, subject `device-<channelId>`).
3. The device opens the WebSocket and sends `hello` (below). The manager sends
   `device-channel-open` (with the same `iceServers`) to the machine; every later device
   message becomes a `device-channel-frame`.
4. The machine agent maps `localUser` to a UID and forwards to that session's socket. The
   socket lives in the session's own `0700` runtime directory, with an ACL for
   `appmage-agent` only, so its path proves which UID is listening. No socket: the agent
   answers `device-channel-close {reason: "no-session", remoteLogin: true}`. It never starts
   a session.

### Frames (manager ↔ agent)

```json
{ "type": "device-channel-open",  "channelId": "<uuid>", "localUser": "alice",
  "deviceId": "<id>", "iceServers": [ … ], "hello": { "t": "hello", … } }
{ "type": "device-channel-frame", "channelId": "<uuid>", "data": "<JSON text, ≤ 1 MiB>" }
{ "type": "device-channel-close", "channelId": "<uuid>", "reason": "no-session|closed|refused|…",
  "message": "…", "remoteLogin": true }
```

Both directions use `device-channel-frame` and `device-channel-close`; only the manager sends
`device-channel-open`. `data` is opaque to the relay. A manager keeps at most 16 channels per
machine; an agent disconnect closes all of them with `reason: "machine-offline"`.

The agent command `device-revoked` and the link coming back up reach every running
session's `DeviceTrustService` (`handleRevocation`, `syncRevocations`). In delegated mode the
machine agent passes them on over each session's `device-channel.sock` as
`{type: "device-revoked", payload}` / `{type: "link-up"}`. A revocation closes that device's
live channels at once.

### Handshake (device ↔ session)

All values are base64url. Ephemeral keys are X25519 (raw 32 bytes). Device and machine keys
are ECDSA P-256 (`ES256`, SPKI DER, signatures IEEE P1363 r‖s) or Ed25519 (`EdDSA`).

1. device → `{t:"hello", v:1, deviceId, deviceKey:{alg, spki}, presenceKey:{alg, spki},
   eph, nonce(16 bytes), ticket}`
2. session → `{t:"accept", v:1, machineKey:{alg, spki}, eph, nonce, sig}`. The machine's
   `nonce` is a fresh `DeviceTrustService.challenge()`.
3. Both compute `TH = SHA-256("appmage-device-channel:v1\n" + lines)` where `lines` are
   `channelId, machineId, localUser, deviceId, deviceKey.spki, presenceKey.spki, device eph,
   device nonce, machineKey.spki, machine eph, machine nonce`, one per line.
   `sig = Sign_machine("appmage-device-channel-machine:v1\n" + hex(TH))`. The device checks it
   against the machine key it pinned for that machine. The machine key is for now one P-256 key
   per user session (`$XDG_STATE_HOME/appmage/device-channel/machine-key.json`, 0600).
4. Keys: `HKDF-SHA256(X25519 secret, salt = TH, info = "appmage-dc/1 d2m" | "appmage-dc/1 m2d")`,
   32 bytes each, AES-256-GCM.
5. Every later message is a record `{t:"r", n, c}`: `n` is the per-direction counter from 0,
   the IV is 4 zero bytes ‖ `n` as 64-bit big-endian, AAD is the channel id, and `c` is
   ciphertext ‖ tag. A record whose `n` is not the next one closes the channel.
6. The device's record 0 is `{t:"auth", sig, proof}`:
   - `sig = Sign_device("appmage-device-proof:v1\n" + JSON{channelId, machineId, th: hex(TH)})`
     binds the device key to this channel's keys.
   - `proof = Sign_device("appmage-device-proof:v1\n" + ticketId + "\n" + machineId + "\n" + nonce)`
     is the device's proof over the machine's challenge.
   The session first checks that the ticket names the same device and presence keys as the
   hello. It then calls `DeviceTrustService.admit({ticket, challengeId, signature: proof,
   capability: "assistant"})`, which checks the portal signature, expiry, machine, local user,
   one use per ticket, a changed key, and the person's consent on first use. Last it calls
   `attach(deviceId, {kind: "assistant-channel", close})`. Then it answers record 0
   `{t:"ready", user, machineId, appId: "org.appmage.MageLink", deviceId, ticketVerified}`.
   Nothing else is accepted before `ready`.

### Messages inside records

```json
{ "t": "call",   "id": 1, "method": "AiAgentRpc.chat", "params": { "threadId": "…", "message": "…" } }
{ "t": "result", "id": 1, "ok": true, "result": { … } }
{ "t": "result", "id": 1, "ok": false, "error": { "code": "…", "message": "…" } }
{ "t": "event",  "topic": "agent:stream-delta", "data": { … } }
{ "t": "rtc",    "kind": "offer|answer|ice|stats|unavailable", … }
{ "t": "switch" }
```

Methods and events are the Assistant window's own (allow-list in
`system-ui-server/src/server/ai/remote/RemoteAssistantAllowList.js`). Calls run as the
person's local user with app id `org.appmage.MageLink` and the device id in the request
context. An `agent:approval-request` event carries `requestDigest` =
`SHA-256 hex of JSON [id, threadId, toolName, description]`.
`AiAgentRpc.answerApproval` (and `resumeToolApproval`, routed the same way) takes
`{approvalId, approval}`. `approval` is the device's envelope signed by the presence key:
`{v:1, kind:"appmage-device-approval", payload, signature}`, where the payload holds
`{kind, deviceId, machineId, requestId, requestDigest, at (s), decision: allow|deny,
approvalId (one use)}`. `DeviceTrustService.verifyApproval` checks it, and it is answered
through the approval router as channel `device`. A request that needs the administrator
password can only be denied from a device.

### WebRTC path

1. After `ready` the device sends `{t:"rtc", kind:"offer", sdp}` with one data channel
   `appmage-assistant` (ordered). It goes inside the records, so the relay cannot swap the
   DTLS fingerprints. ICE candidates follow as `{t:"rtc", kind:"ice", candidate, sdpMLineIndex}`.
2. The session starts `device-rtc-peer.py` (GStreamer `webrtcbin`, the stack streamd uses,
   via PyGObject: nothing to compile). It is given the channel's `iceServers` and answers with
   `{t:"rtc", kind:"answer"}` and its own candidates. The helper only ever sees sealed
   records. If it cannot start, the session answers `{t:"rtc", kind:"unavailable"}` and the
   relay keeps carrying records.
3. The switch:
   - The device switches first. When its data channel opens, it sends `{t:"switch"}` as its
     **last relay record** and sends every later record on the data channel.
   - The session switches when it has the device's switch and its own end of the channel is
     open. It also sends `{t:"switch"}` as its last relay record.
   - The counters continue across both paths. A data-channel record that overtakes the other
     side's switch waits in a small queue. After the switch, a relay record closes the channel
     (`bad-record`).
   - A record over 16 KiB crosses the data channel in pieces (`{t:"frag", d}` …, the last one
     with `end: true`), which are joined before decryption. SCTP's usual 64 KiB message limit
     silently dropped a large `listThreads` result before this was added.
4. If the data channel drops after the switch, the channel closes and the device reconnects.
   The Assistant turn keeps running on the machine.
5. The device reads the selected ICE candidate pair (`getStats`) to tell `host`, `srflx`,
   `prflx` and `relay` (TURN) apart. The session can send its own view as
   `{t:"rtc", kind:"stats", pairs}`.

### Voice (design; first cut pending)

Voice uses the same peer connection, so it is direct too. The device adds an Opus audio
track (sendrecv) to the offer. `device-rtc-peer.py` decodes it to 16 kHz mono PCM for the
existing voice pipeline's STT input. The Assistant's TTS output (24 kHz PCM) is encoded
back to Opus on the same track. `RealtimeVoiceService.createSession` already takes a
`config.sessionFactory`. A `WebRtcVoiceSession` beside `PipeWireVoiceSession` swaps the
PipeWire capture/playback for the helper's PCM pipes. The rest (wake-free turn taking,
barge-in, the voice model) is unchanged. Start and stop are calls on the channel
(`voice.start` / `voice.stop` on the allow-list), and renegotiation (the new track's offer)
goes inside the records like the first offer.

---

## Reconnect Backoff

If the WebSocket connection drops for any reason (network loss, manager restart, Supernet instability), `AgentConnectionService` reconnects with exponential backoff:

| Attempt | Wait before retry |
|---|---|
| 1 | 5 seconds |
| 2 | 10 seconds |
| 3 | 30 seconds |
| 4 | 60 seconds |
| 5+ | 300 seconds (5 minutes, capped) |

The backoff counter resets to 0 after a successful `hello-ack`.

Pending command results that were in-flight when the connection dropped are discarded. The manager will re-issue commands for critical operations (e.g., user sync) if the agent reconnects within a grace window (10 minutes).

---

## Security Contracts

- The agent JWT is signed with `HS256` using a secret shared between OSPortal and OSPortalAgentManager (kept in the hosted service's secret configuration, never in the repository).
- JWT expiry is 30 days. OSPortalAgentManager issues a `token-refresh` command 7 days before expiry while the agent is connected.
- The WebSocket endpoint (`/agent/connect`) does not accept unauthenticated connections. A missing or invalid `hello` frame within 5 seconds results in connection close.
- Command frames from the manager are not independently signed. The security boundary is the authenticated WebSocket session itself.
- Agent tokens are machine-scoped (`sub` = machineId). A compromised token can only impersonate that specific machine.

---

## NATS Integration (OSPortalAgentManager Horizontal Scaling)

Each `OSPortalAgentManager` replica subscribes to NATS subjects for the machines whose WebSocket connections it holds:

- **Presence**: On `hello-ack`, publish to `agent.presence.<machineId>`: `{ sessionId, replicaId, connectedAt }`
- **Command routing**: Each replica subscribes to `agent.<machineId>.cmd`. When a command arrives, the replica finds the local socket and delivers it.
- **Heartbeat relay**: Heartbeat frames are published to the global `osportal.machine.events` channel for consumption by OSPortal's `MachineRegistryService`.
- **Result relay**: Results are published to `osportal.agent.result.<commandId>` so the originating OSPortal request can await them.
