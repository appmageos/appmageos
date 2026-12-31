---
title: Agent Connection Protocol
description: Complete WebSocket frame protocol specification between AgentConnectionService (AppMageOS) and OSPortalAgentManager.
status: active
author: architecture-team
date: 2026-07-12
guide: architecture
version: 0.3.0
last_updated: 2026-12-23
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

The JWT is issued by OSPortal when the computer joins. A computer stays connected for as long as it belongs to the
account, also after a long time switched off; see "Security Contracts".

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

For a private desktop (`mode: "virtual"`), `username` in `remoteSessions` is the OS user signed in
there now, as Root1 knows it, also when that person signed in at the desktop's own login screen.
The field is absent while nobody is signed in and when Root1 cannot say; the heartbeat goes out
either way. `get-status` lists the sessions the same way.

The machine agent's services find each other only in the map in `apps/machine-agent/main.js`. A service whose
name is missing there fails at run time, so `tests/machine-agent-services.test.js` checks every name its code
asks for. When `metrics` can't be read it is empty, and the agent logs why, once per cause.

The manager answers each heartbeat with `heartbeat-ack` or `heartbeat-nack`. It updates the machine's `lastSeen` and `metrics` in OSPortal's `MachineRegistryService` via NATS.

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
| `ask-remote-session` | `{ sessionId, mode, username, allowLoginScreen, vmName, ownerUser, requestedBy: { deviceId, ticket } }` | `DeviceDesktopGate.ask(...)`: may this device have that desktop? Sent before create and reconnect, which are refused without its yes ([What a MageLink device may do](../../../../specs/device-permissions.md)). Only to a computer whose heartbeat has `asksForDevices: true` |
| `cancel-ask-remote-session` | `{ sessionId }` | `DeviceDesktopGate.cancel(...)`: takes the question back, closes nothing |
| `create-remote-session` | `{ sessionId, mode, agentManagerUrl, vmName, username, allowLoginScreen, displayTarget, audio, policy, signalingToken, turnServer, requestedBy: { deviceId } }` | `RemoteSessionService.requestSession(...)` |
| `remote-session-signal` | `{ sessionId, signal }` | `RemoteSessionService.handleSignal(...)` |
| `resize-remote-session` | `{ sessionId, displayTarget }` | `RemoteSessionService.resizeSession(...)` |
| `reconnect-remote-session` | `{ sessionId, signalingToken, rejoin, requestedBy: { deviceId } }` | `RemoteSessionService.reconnectSession(...)` |
| `close-remote-session` | `{ sessionId }` | `RemoteSessionService.closeSession(...)` |
| `execute-job` | `{ jobId, operation, payload, requestedBy? }` | `CommandExecutionService.executeJob(...)` (typed jobs from `RemoteJobService`). What changes a virtual machine needs this computer's yes first ([Virtual machines](../../../../specs/device-permissions.md#virtual-machines)) |
| `device-revoked` | `{ notice }` | Portal-signed device revocation, applied by each session's `DeviceTrustService` |
| `de-enroll-machine` | `{}` | The account removes this computer: see below |

### `de-enroll-machine`

When the account removes this computer, the computer:

1. ends the MageLink device channels and closes every remote session, also one
   that is still being opened;
2. has Root1 remove the enrolment (`appmage-rootctl machine-removed`, Root1
   `MachineRemoved`): the agent's config and token, the enrolled marker, the
   machine-wide summary and an unused installation approval, and turn the mesh
   off, also when an administrator had switched it on. Root1 checks that the
   mesh service has stopped;
3. answers `ok`, ends the connection and never connects with this enrolment
   again, also after a restart.

`ok` means all of it is done. Otherwise the answer is `REMOVAL_INCOMPLETE` and
names each step that is not done. The connection then stays open, and the same
command again finishes the removal. When Root1 fails, the agent's config and
token stay, so the computer can still be reached after a restart.

Files, sign-ins and settings of the people on the computer are not touched.
A person's session may keep its own copy of the enrolment in their home. Root1
records the machine id the computer gave up in
`/var/lib/appmage/machine-removed.json` (readable by all, no secrets). A
session with a copy of that enrolment drops it at once when it is open,
otherwise at the next login, before anything connects. Leaving the account on
the computer writes the same record; a new join removes it.

`MachineRemoved` takes no input. Its polkit action
`org.appmage.machine-removed.clear` is given to the `appmage-agent` service
user only. People leave an account through `RemoteAgentClear`, which needs an
administrator. Both use the same code, and so do the two callers
(`helpers/machine-enrollment.js`).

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

### `heartbeat-nack` (manager → agent)

```json
{ "type": "heartbeat-nack", "machineId": "<id>", "reason": "…", "code": "machine-lost" }
```

The portal looked this computer up and refuses it: it was removed, belongs to another account, or
(`code: "machine-lost"`) was reported lost. The computer then closes all its remote sessions and
its device channels (as `revoked`) itself; a lost computer also locks, and neither waits for the
other. A session that could not be closed is tried again at the next refusal, and one that was
still being opened is closed as soon as it is open.

**This frame, on the authenticated connection and with this computer's own `machineId`, is the
only refusal.** A lost or silent connection, a close code (also 4001 and 4003), and a refused
connect (401, 403, 503) can also come from a fault, so they end nothing; the computer reconnects,
and a real refusal is then said in this frame. The portal must send it only after a successful
lookup, never when the lookup failed.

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
{ "type": "device-channel-close", "channelId": "<uuid>", "reason": "no-session|closed|refused|not-asked|…",
  "code": "DEVICE_NOT_ALLOWED", "message": "…", "remoteLogin": true }
```

`code` is there when the session refused the device (`DEVICE_*`, `TICKET_*`, `PORTAL_*`), so the
device can say why in its own words and language. `message` is English and for logs, except with
`DEVICE_SCREEN_LOCKED`: there it is in the computer's language, and a device that doesn't know the
code shows it.

Both directions use `device-channel-frame` and `device-channel-close`; only the manager sends
`device-channel-open`. `data` is opaque to the relay. A manager keeps at most 16 channels per
machine; an agent disconnect closes all of them with `reason: "machine-offline"`.

The agent command `device-revoked` and the link coming back up reach every running
session's `DeviceTrustService` (`handleRevocation`, `syncRevocations`). In delegated mode the
machine agent passes them on over each session's `device-channel.sock` as
`{type: "device-revoked", payload}` / `{type: "link-up"}`. A revocation closes that device's
live channels at once.

**Access taken away.** `reason: "revoked"` means the device, or its right to this computer, was
removed. Any other reason only means the connection is gone, and a running Assistant turn goes on.
On `revoked` the session ends every Assistant turn that was started from that channel, and from
earlier channels of the same device that had dropped: running, queued, or waiting on an approval
(its request is closed and nothing runs), with the sub-agents it started. A turn belongs to the
channel that started it, whoever approved a step of it. Turns started at the computer or from
another channel go on, also in the same conversation. The person at the screen gets one
notification, only when something was stopped.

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
   `attach(deviceId, {kind: "assistant-channel", close})`. Then it answers
   `{t:"ready", user, machineId, appId: "org.appmage.MageLink", deviceId, ticketVerified}`.
   Nothing else is accepted before `ready`.
7. When admission needs the person at the computer, the session sends the record
   `{t:"waiting", for:"person", timeoutMs}` before it shows the question, so the device can say
   that someone must answer on the computer. `timeoutMs` is the time left to answer: 60000, or
   less when the device joins a question that is already open. No `waiting` is sent when nobody
   is asked (a known device, an account policy, or the quiet minute after a refusal). A device
   ignores records it doesn't know. The channel then ends in one of these ways:
   - `ready`: allowed.
   - closed with reason `refused` and code `DEVICE_NOT_ALLOWED`: the person chose Don't allow,
     closed the question, or didn't answer in time. For 60 s the device is refused without a
     new question.
   - closed with reason `refused` and code `DEVICE_SCREEN_LOCKED`: the screen is locked, so
     nobody was asked. After unlocking, the next connection asks at once.
   - closed with reason `not-asked` and code `DEVICE_QUESTION_NOT_SHOWN`: the question never
     reached the screen (no desktop, or behind another dialog until its time was up).
     Nobody refused, so the next connection asks again at once.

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

While the connectivity signal says there is no internet, no attempt is made. The connection waits
for the shared `OnlineGate`, which checks again about every 45 s that "offline" is still true, and
connects at once with the backoff reset when it is not
([First-Run Experience and Connectivity](../../../../specs/first-run-experience-and-connectivity.md) §2).
An attempt that has no answer after 30 s (a proxy that accepts while the manager behind it restarts)
is ended and counts as failed, so every attempt leaves a next one.

The first attempt after a start waits up to 15 s for the first connectivity answer, so a boot whose
Wi-Fi or resolver isn't up yet doesn't begin with a failed lookup.

These shorten the wait, always with the same jitter:

- For 15 minutes after losing a link that had worked, a server that is away (its proxy answers 502,
  503 or 504, or the connection is refused) is asked again at the 60 s step at the latest (45 to 75 s
  with jitter). Someone may be looking at it, and a restart takes minutes. Later the table applies.
- For 10 minutes after boot or a network change, a failure **without any answer** from the server
  doesn't grow the backoff past its 30 s step: Wi-Fi, address or resolver may still be settling. An
  answer (a refusal, or a connection that opened) and any later failure back off as above.
- Another network or address (Root1's `networkChangedAt`, in-process event `network-changed`) resets
  the backoff and connects at once, also when the internet was reachable before and after.
- When the connectivity state goes from `degraded` to `available`, a longer wait is cut to the 30 s step.
- Opening Quick Settings, or Settings › Mesh or AppMage Account, while disconnected tries at once,
  if no attempt was made in the last 15 s. It doesn't reset the backoff.

A `Retry-After` in the server's answer (seconds or a date, taken as at most an hour) goes before all of
these: no automatic try is made earlier, and tries are spread over at least the 10 s after it. Only a
person's "Try again" goes ahead of it.

Every failure leaves lines that a release image keeps (warning): the error, with the address that
refused, then `attempt failed` or `connection lost` with the close code, whether the server answered, the
connectivity state, the time since boot and since the network changed, and the next attempt. The
recovery line says how many attempts failed and for how long.
`journalctl -u appmage-machine-agent -p notice` shows them.

### State and "Try again"

The state (`/run/appmage/machine-agent/connected` when the machine agent holds the connection) has
`state`, a cause `code`, its plain words in `reason`, and `nextAttemptAt`. The words are in one table,
`client/core/ControlChannel.js`, which are also the translation keys. Close codes and raw errors are
only in the log.

`SupernetRpc.retryConnection` (`os-cfg account reconnect`) tries now, in the process that holds the
connection. A session reaches the machine agent through `/run/appmage/machine-agent/control.sock`:
one line `{"op":"retry"}`, one line back with the result and the state. Any local user may ask, since
the connection serves every user; nothing else is accepted. Requests at the same time share one try,
and one within 10 s of the last only reads the state.

Pending command results that were in-flight when the connection dropped are discarded. The manager will re-issue commands for critical operations (e.g., user sync) if the agent reconnects within a grace window (10 minutes).

---

## Security Contracts

- The agent JWT is signed with `HS256` using a secret shared between OSPortal and OSPortalAgentManager (kept in the hosted service's secret configuration, never in the repository).
- A computer's token counts together with its record at the portal. Removing the computer, leaving the account, reporting it lost or deleting the account ends it at once. A trial computer's token also ends at its date.
- Whatever ends by itself on the computer (tokens, keys, leases) is listed with its length and who renews it in `project/agent-contracts/lifetimes.policy.json`; `scripts/check-lifetimes.mjs` fails on a new one without an entry.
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
