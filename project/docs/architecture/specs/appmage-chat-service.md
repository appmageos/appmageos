---
title: AppMage Chat Service (the AppMage transport in Chat)
description: Proposal for an end-to-end encrypted chat service tied to the AppMage Account, shipped as one more transport in the existing Chat app. Compares Matrix, MLS, the Signal protocol, XMPP with OMEMO and a protocol of our own; recommends MLS (RFC 9420) with OpenMLS and a stateless delivery service in the portal. Covers the transport interface, message model, multi-device sync, media on R2, push, key backup, verification, contact discovery, abuse controls, the Assistant and os-cfg, the threat model, UX wording, phases with acceptance criteria and what fits 0.3.
guide: architecture
version: 0.1.0
last_updated: 2026-12-12
maturity: concept
---

# AppMage Chat Service (the AppMage transport in Chat)

Status: **proposal for review**. No code exists for the service. This
document holds the expected behaviour; tasks are cut from the numbered
acceptance criteria in §14.

## 1. Decision asked for, and the short answer

The idea (2026-12-12): an AppMage chat account, so that AppMage
people can message each other directly on all their devices. Narrowed: **the AppMage chat service is another transport in the existing
Chat app**, next to WhatsApp and the others. It is not a separate app. It uses
the same message model and the same UI for threads, media, edits and deletes.
Each conversation shows its transport. Bridging other networks through our
server is out of scope: each network stays its own transport on the device.

**Recommendation:**

1. **Protocol: MLS (RFC 9420), using OpenMLS (MIT licence).** Every device is
   an MLS member. A 1:1 chat is a two-person MLS group. The server never sees
   content.
2. **Server: a small delivery service in the portal (MageLink).** It is
   stateless and scales on our existing NATS pattern. It stores ciphertext
   mailboxes and orders MLS commits per group. It is not a Matrix homeserver,
   an XMPP server or a Signal server.
3. **Device side: one sandboxed Rust helper per user session
   (`appmage-chatd`)** holds the MLS state and keys, in the style of the
   WhatsApp bridge. It feeds the Chat app through a new `ChatTransport`
   interface that WhatsApp and the local source also implement.
4. **Reuse what exists:** the account sync key and its device hand-over
   (account-sync.md) for key backup and new-device admission, the push
   gateway's hint-only pushes, R2 for encrypted media, and the Chat app's
   SQLite store, outbox, search and UI.
5. **For 0.3: foundations only, not the service.** In 19 days we can ship the
   `ChatTransport` interface, the per-conversation transport badge, the
   operation model for edits, deletes and reactions that closes the Chat
   edit/delete class of bugs, and a crypto spike with a decision record. The service itself
   needs a security review before any person's messages go through it. §14
   gives the phases.

**Fallback:** if the Phase 1 spike fails its gates (§14, P1-AC5), use
Matrix with a Tuwunel homeserver (Apache-2.0), federation off, and
matrix-rust-sdk. §4 explains why this is second choice and not first.

## 2. What exists today (read before designing)

### 2.1 The Chat app

- **Spec:** `unified-chat-architecture.md`. Chat is an OS-level dataset with a
  provider layer (§6), canonical conversations, messages and parts (§13–§26),
  an outbox (§43), idempotency (§48), ingest (§49), deletes and edits
  (§51–§52), a provider contract (§166–§168) and `os-cfg chat` (§161).
- **Code:** `system-ui-server/src/server/services/UnifiedChatService.js`,
  `src/server/chat/` (`ChatStorage`, `ChatSqliteDatabase`, `ChatMutationEngine`,
  `ChatBlobStore`), the client in `apps/chat/`, the WhatsApp bridge in
  `apps/whatsapp-bridge/` (Baileys 7.0.0-rc14, one sandboxed process per
  account) and `WhatsAppBridgeManager.js`.
- **The provider contract is not code yet.** `UnifiedChatService` branches on
  `source.providerType === "whatsapp"` in about twenty places (resync,
  backfill, media, photos, send, edit, delete, react). `_dispatchProviderMutation`
  handles `local` and `whatsapp` and throws for anything else. A second real
  transport can't be added cleanly until this is a real interface (§5.1).
- **A `local` source exists** ("AppMage Local Chat", `source_local_default`).
  It acknowledges sends locally and reaches nobody. The AppMage transport
  replaces it as the real thing; the local source stays for tests.
- **Behaviour spec:** `apps/chat/docs/usage.md`, "Behaviour" (deletes and
  edits made elsewhere, order, safe rendering). The AppMage transport must meet
  it unchanged.

### 2.2 The 2026-12-12 Chat pass (commit 271a2088)

The pass fixed delete for everyone, delete for me and edits made on other
devices, queued remote edits and deletes behind message ingest, scoped lookups
to the account's source, purged deleted content from search and previews, and
escaped every remote string. Still open: whole-chat clear,
blob removal on delete, local edit/delete marked before the provider
acknowledges, reaction lookups not scoped to the source, a location preview
that calls an external map server, and English-only server strings.

The lesson for this design: **every one of these bugs came from treating an
edit, delete or reaction as a side effect of a message event instead of as its
own typed operation on a stable message id.** §6 makes that the model for
every transport.

### 2.3 Account, sync, devices and push

- **Account model** (`appmage-account-sign-in.md`): an AppMage Account is a
  plan with people (logins, identified by email) and machines. A chat identity
  belongs to a **person (login)**, never to the plan or a machine.
- **Account sync** (`account-sync.md`): one sync key per person, made on the
  first computer, never sent to the portal; AES-256-GCM records; a new
  computer gets the key from one that has it through a commit-then-reveal
  check code (`SyncHandover.js`), or through the sync code.
  This is exactly the trust ceremony a chat key backup needs (§7.6).
- **Device channel and MageLink** (`agent-connection-protocol.md`,
  `magelink-connector-app.md`): per-device keys, an end-to-end
  channel from the phone app to a session, and the push gateway
  (`MageLink/docs/push-gateway.md`): pushes carry a hint only, with an optional
  `sealed` preview encrypted to the device's hint key.
- **Horizontal scaling:** portal replicas talk over NATS
  (`agent.<machineId>.cmd`, `osportal.agent.result.<id>`); no replica holds
  state another can't rebuild. The mesh spec (`appmage-mesh-network.md` §5.2)
  follows the same rule. The chat service must too.
- **Storage:** the portal has `DatabaseService` (used by `SyncStoreService`)
  and an `R2Client` with a `mediaBucket` setting.

## 3. Requirements

From the product brief and the repository rules. Every option in §4 is judged on these.

| # | Requirement |
|---|---|
| R1 | End-to-end encryption by default. The server never sees message content, media or previews. |
| R2 | Multi-device: every computer of the person (and later the phone and web) sends and receives, and sees what the others sent. |
| R3 | Groups that scale (hundreds of members without per-message cost growing with group size). |
| R4 | Media stored on R2, encrypted on the device. |
| R5 | Push that never carries content. |
| R6 | Key backup and recovery tied to the AppMage Account. |
| R7 | Identity verification between people. |
| R8 | Spam and abuse controls that don't read content. |
| R9 | Horizontal scaling on our NATS pattern; no sticky in-memory state. |
| R10 | Running cost and operations sensible at 10k people. |
| R11 | Licence fits: AppMageOS is Apache-2.0; the portal is our own service code. |
| R12 | Interop later (DMA, MIMI) stays possible. |
| R13 | The Assistant acts only on the person's own device, after decryption, with consent. |
| R14 | `os-cfg` and the Assistant's `os` tool stay one definition (AGENTS.md). |
| R15 | It plugs into the Chat app as one more transport, with the same model and UI. |
| R16 | Contact discovery never uploads an address book in plaintext. |
| R17 | The chat identity exists as soon as the person signs in. |

## 4. Options compared

### 4.1 Matrix (our own homeserver, federation off or on)

- **Servers.** Synapse and Dendrite moved to AGPL-3.0 in November 2023 under
  Element, with a CLA so Element can sell non-AGPL licences [S1][S2]. Tuwunel,
  the successor to conduwuit, is Apache-2.0, written in Rust, with tagged
  releases about monthly (v1.9.0, August 2026) [S3][S4]. It is one process
  with an embedded RocksDB store; it does not scale out horizontally the way our
  portal replicas do.
- **Crypto.** Olm (Double Ratchet) for device-to-device and Megolm for rooms,
  in vodozemac (Apache-2.0, audited by Least Authority in 2022) [S5]. In
  February 2026 the Matrix security team answered a public report on vodozemac:
  they confirmed the Olm 3DH path did not reject all-zero X25519 outputs,
  disputed the impact, and noted Olm v1's truncated 64-bit MACs as a known
  trade-off [S6]. Megolm shares a sender key per device over Olm to every
  other device; the cost of adding a device or member grows with the room, and
  "unable to decrypt" errors when key sharing misses a device have been the
  best-known Matrix bug class for years. Matrix has MLS on its long-term
  roadmap but no dated plan [S7].
- **Clients.** matrix-rust-sdk (Apache-2.0) is mature, with simplified sliding
  sync (MSC4186) and next-generation auth (MSC3861, merged into the spec in
  2025) [S8][S9]. It has its own SQLite store and sync model, which would
  duplicate Chat's store; the transport would mirror into `chat.db`.
- **Strengths.** The fastest path to working multi-device E2EE, key backup
  (SSSS), cross-signing and emoji verification, push (Sygnal, with
  `event_id_only` pushes), and a large ecosystem. Matrix people (Hodgson,
  Ralston) co-author the IETF MIMI drafts [S10].
- **Weaknesses for us.** A second stateful server stack with its own database
  and auth beside the portal; the room DAG and state resolution are heavy for
  what are mostly 1:1 and small groups; federation is a large attack and
  abuse surface (we would keep it off, which removes Matrix's main advantage);
  Synapse's AGPL would bind portal changes. Megolm's group cost and UTD class
  are exactly the multi-device problems we want to avoid by design.

### 4.2 MLS (RFC 9420) with OpenMLS and our own delivery service

- **Standard.** RFC 9420 (2023) and its architecture RFC 9750 [S11]. MLS is
  now the encryption of RCS Universal Profile 3.0 (GSMA, March 2025), shipped
  by Google Messages and by Apple in iOS 26.5 (2026) [S12][S13]. Discord's
  DAVE protocol uses MLS for group keys in end-to-end encrypted voice and
  video, standard for every call since March 2026, audited by Trail of Bits
  [S14]. The IETF MIMI group builds interop on MLS (`draft-ietf-mimi-protocol-07`,
  November 2026, still a draft) [S10].
- **Library.** OpenMLS: Rust, MIT, maintained by Phoenix R&D and Cryspen,
  audited by SRLabs (funded by the Sovereign Tech Agency; eight findings, one
  high, fixed or being fixed), current release 0.8, not yet 1.0 [S15][S16].
- **Strengths.** Group operations cost O(log n); a message is encrypted once
  for the whole group; forward secrecy and post-compromise security per epoch;
  devices are ordinary members, so multi-device has no separate key-sharing
  path to go wrong. The delivery service is simple (ordered commits per group
  plus mailboxes) and fits our stateless-replica pattern. MIT fits Apache-2.0
  and our portal. The MLS exporter gives call keys later (SFrame, RFC 9605),
  as DAVE does.
- **Weaknesses.** We build more ourselves: the delivery service, the key
  package directory, device management, history for new devices (MLS gives a
  new member no past messages by design), key backup and verification UX.
  OpenMLS is pre-1.0, so we pin a version and own upgrades.

### 4.3 Signal protocol (libsignal) with our own server

- libsignal is AGPL-3.0 and Signal says use outside Signal is unsupported
  [S17]; Signal-Server is AGPL-3.0 too. Shipping libsignal in AppMageOS would
  make those components AGPL; running a modified Signal-Server would oblige us
  to publish the portal parts.
- The protocol itself is excellent for 1:1 (X3DH/PQXDH, Double Ratchet,
  sealed sender). Groups use sender keys, with the same per-device fan-out cost
  as Megolm. Multi-device means every sender encrypts to every device of every
  recipient.
- Meta's DMA interop reference offer prefers the Signal protocol [S18], which
  is the only point in its favour for later interop.
- Verdict: good crypto, poor licence fit, and we would still build the whole
  service.

### 4.4 XMPP with OMEMO

- Servers: Prosody (MIT), ejabberd (GPL-2.0). OMEMO is the Signal double
  ratchet over XMPP. Deployed clients are split between the old
  `eu.siacs.conversations.axolotl` namespace and OMEMO:2 (XEP-0384 0.8+), and
  often fail to interoperate; MLS for XMPP is discussed but has little recent
  work [S19].
- Group encryption is per-device fan-out like Signal; server-side archives
  (MAM) and push (XEP-0357) exist.
- Verdict: a mature server we don't need, plus a fragmented E2EE layer. No.

### 4.5 A protocol fully our own

- We would design key agreement, ratchets and group keying ourselves. That is
  the one thing a small team must not do: the review burden is huge and there
  is no interop story. What we do own is the delivery service and the message
  format inside MLS, both of which are ordinary engineering.
- Verdict: no new cryptography. Own the transport and the application format;
  use MLS for the cryptography.

### 4.6 Scorecard

`++` strong, `+` good, `0` neutral or needs our own work, `-` weak, `--` blocker.

| Requirement | Matrix (Tuwunel) | MLS + own DS | Signal + own server | XMPP + OMEMO | Own protocol |
|---|---|---|---|---|---|
| R1 E2EE by default | + (rooms opt-in by config; we force it) | ++ | ++ | 0 (client-dependent) | -- (unreviewed) |
| R2 multi-device | + (UTD risk) | ++ (devices are members) | + (fan-out) | 0 | 0 |
| R3 groups at scale | 0 (Megolm fan-out of keys) | ++ (log n) | 0 | 0 | ? |
| R4 media on R2 | + (needs media repo work) | ++ (we write it) | + | 0 | + |
| R5 push without content | + (event_id_only) | ++ (existing gateway) | + | + | + |
| R6 backup tied to account | + (SSSS, own passphrase) | + (reuse sync key) | 0 (SVR is Signal-only) | - | 0 |
| R7 verification | ++ (cross-signing, SAS) | + (we build SAS on our handover) | ++ | 0 | 0 |
| R8 abuse without content | 0 (federation off helps) | + | + | 0 | + |
| R9 NATS scaling | - (stateful single process) | ++ | 0 | - | ++ |
| R10 cost at 10k | + | ++ | + | + | + |
| R11 licence fit | + (Tuwunel) / - (Synapse) | ++ (MIT) | -- (AGPL) | + | ++ |
| R12 interop later | + (MIMI authors, bridges) | ++ (MIMI is MLS; RCS is MLS) | + (Meta DMA offer) | 0 | -- |
| R13–R15 fit with Chat | 0 (second store to mirror) | ++ (designed for it) | + | 0 | + |
| Time to first working alpha | **fastest** | slower | slow | medium | slowest |

**Why MLS first:** it is the only option that is strong on encryption, groups,
licence, scaling on our pattern and future interop at once, and its two real
costs (our own delivery service and history for new devices) are ordinary
engineering we can specify and test, not cryptography. Matrix is the honest
fallback because it is faster to a demo; it loses on scaling pattern, a second
stateful stack, Megolm's multi-device failure modes and, for Synapse, licence.

## 5. Architecture

```
 Person's computer (one user session)                        Portal (MageLink replicas)
 ┌───────────────────────────────────────────────┐          ┌──────────────────────────────────┐
 │ Chat app (UI, unchanged components)            │          │ ChatDeliveryService (stateless)   │
 │        │ ChatRpc / events                      │   WSS    │  directory: people, devices,      │
 │ UnifiedChatService ── ChatTransportRegistry    │◄────────►│   key packages, discoverability   │
 │        │            ├ WhatsAppTransport ─► bridge│ /chat/v1 │  groups: commit order per group   │
 │        │            ├ LocalTransport             │          │  mailboxes: per-device ciphertext │
 │        │            └ AppMageTransport           │          │  media: presigned R2 URLs         │
 │        │                    │ unix socket (0600) │          │  abuse: rate limits, requests,    │
 │ chat.db (SQLite, FTS5)      ▼                    │          │   blocks, reports                 │
 │ blobs/              appmage-chatd (Rust, OpenMLS) │          └──────┬───────────────────────────┘
 │                      MLS state, device keys,     │                 │ NATS: chat.dev.<deviceId>,
 │                      sealed with the keyring     │                 │ chat.grp.<groupId> (wake only)
 └───────────────────────────────────────────────┘          DatabaseService (Mongo)   R2 (ciphertext)
                                                             PushGatewayService (hint-only pushes)
```

### 5.1 The `ChatTransport` interface (extending the Chat app)

The existing provider contract (`unified-chat-architecture.md` §166–§168)
becomes code. "Transport" is the word used in the UI and in this spec;
`providerType` stays the stored column name (`chat_sources.provider_type`).

**New files** in `system-ui-server/src/server/chat/transports/`:

- `ChatTransport.js`: the base class. One instance per chat source.
- `ChatTransportRegistry.js`: maps `providerType` to a transport class;
  `UnifiedChatService` asks it for the source's transport.
- `WhatsAppTransport.js`: moves today's `providerType === "whatsapp"`
  branches out of `UnifiedChatService` (send, sendMedia, edit, delete, react,
  markRead, resync, backfill, media and photo fetch) and wraps
  `WhatsAppBridgeManager`. **No behaviour change**; the existing tests
  must pass unchanged.
- `LocalTransport.js`: today's `local` branch.
- `AppMageTransport.js`: talks to `appmage-chatd` (§5.3).

**Methods** (a transport that lacks one declares the capability false; the
UI already hides actions by capability, §86 of the Chat spec):

```text
describe()            -> { providerType, label, icon, securityMode, capabilities }
start(source) / stop()
connectionState()     -> connecting | connected | waiting | needs-action | paused | failed
send(op)              -> { status: acknowledged | uncertain, providerMessageId }
apply(op)             // edit, delete-for-everyone, delete-for-me, react, unreact,
                      // mark-read, pin, unpin, archive, mute, clear-chat, group-*
fetchMedia(part)      -> local blob path
backfill(conversation, cursor)
resync()              // optional
lookupPeople(query)   // optional: AppMage directory; WhatsApp returns []
createConversation(participants, kind)
```

**Events** a transport emits (normalized, never writing `chat.db` itself,
per §168): `message-created`, `op-received` (§6), `receipt-updated`,
`conversation-upserted`, `participant-changed`, `typing-changed`,
`presence-changed`, `connection-changed`.

**New capability keys** (added to the existing `capabilities_json`):
`e2ee` (boolean), `verify` (people can be verified), `deleteForMe`,
`clearChat`, `editWindowSeconds` (null = no limit), `maxGroupSize`,
`messageRequests`, `multiDeviceHistory`.

**Source registration:** `syncAccounts` in `UnifiedChatService` today filters
`providerId === "whatsapp"`. It becomes: every transport class says how it
discovers its sources. The AppMage transport has exactly one source per
signed-in person, created when the AppMage Account is signed in with the
`chat` scope (R17), id `appmage:<loginId>`.

### 5.2 Per-conversation transport display

- Every conversation row and header shows a small transport chip from
  `describe()`: icon plus label ("AppMage", "WhatsApp"). The same person can
  have one conversation per transport; Chat never merges threads across
  transports (Chat spec §3, §189 stay in force).
- The header adds the security mode: "AppMage · End-to-end encrypted",
  "WhatsApp · End-to-end encrypted by WhatsApp" (Chat spec §149).
- New Message (Chat spec §98–§99): when the person has several routes, the
  route chooser lists AppMage first only when both sides have it; the
  Assistant never picks silently (§164).

### 5.3 `appmage-chatd`, the device helper

- Rust, OpenMLS pinned, built in the `appmage-shell-builder` container by
  `scripts/build-os.sh` (AGENTS.md §8). Never a prebuilt in `mkosi.extra`.
- Runs per user session, sandboxed like `appmage-whatsapp@.service`
  (no access to `chat.db`, Contacts or `os-cfg`; writes only its own state
  directory `~/.local/share/appmage/chat/appmage/`, 0700).
- Holds the device's MLS signature key, HPKE keys, group states and the
  person's identity key (§7.2). State is encrypted at rest with a key kept in
  the person's keyring (Wallet), the same keyring that holds the sync key.
  Phase 5 adds `systemd-creds` + TPM2 sealing where a TPM exists, as the mesh
  spec does.
- Speaks to the portal itself (WSS, OAuth token with the `chat` scope) so
  plaintext never passes through any other process than `chatd` and the
  session server. It hands the session server **decrypted, normalized**
  messages over a unix socket. The session server stores them in `chat.db`
  like any transport.
- Why not WASM inside the session server: keys stay out of the JS heap, a
  crash of either side doesn't take the other down, and the sandbox matches
  the WhatsApp bridge, which reviewers already know.

### 5.4 The delivery service (portal)

`ChatDeliveryService` in MageLink, built on AppBuilder `BaseService`. It is
stateless: all state is in `DatabaseService` and R2; NATS only wakes replicas.

| Collection | Content | Server sees |
|---|---|---|
| `chatPeople` | loginId, discoverability, handle (optional), identity public key, blocked list | who exists, who blocked whom |
| `chatDevices` | deviceId, loginId, credential (signed by identity key), lastSeen, revoked | how many devices a person has |
| `chatKeyPackages` | one-use MLS KeyPackages per device (target 100, refill under 20), one last-resort package | nothing about content |
| `chatGroups` | groupId, epoch, member device ids, latest GroupInfo (for external joins by own devices) | membership by device |
| `chatCommits` | (groupId, epoch) unique, ciphertext commit | that a change happened |
| `chatMailbox` | (deviceId, seq) unique, ciphertext, size, received | sizes and timing |
| `chatMedia` | objectKey, size, uploader, recipient count, fetched count, expiry | sizes |
| `chatAbuse` | rate counters, requests, reports (reporter-supplied plaintext only) | what reporters chose to share |

**Commit ordering.** MLS needs one agreed order of commits per group. The
service inserts `(groupId, epoch+1)` with a unique index; the first commit
for an epoch wins and the others get `409 epoch-taken` and retry after
processing the winner. No replica holds a lock in memory.

**Fan-out.** Application messages for a group are written to each member
device's mailbox (`seq` from a per-device counter document), then
`chat.dev.<deviceId>` is published on NATS. The replica that holds that
device's WebSocket pushes the frame; any replica can serve a fetch. A device
acknowledges by `seq`; acknowledged entries are deleted. Undelivered entries
expire after **30 days** (open question Q4), and the sender's device learns
which devices never received a message (§11 wording).

**Wire protocol.** `GET /chat/v1/connect` (WebSocket) with the OAuth token;
frames `hello`, `deliver {seq, groupId, ciphertext}`, `ack {seq}`,
`send {groupId, epoch, ciphertext, recipients?}`, `commit {groupId, epoch,
commit, welcome?, groupInfo}`, `keypackages {add}`, `lookup {email|handle}`,
`media-upload {size}` → presigned PUT, `media-fetch {objectKey}` → presigned
GET. Frames stay small (Chat spec §142); a mailbox page is at most 256 KiB.

**What it can't do:** read content, previews, media, reactions, edits,
deletes or group names (all are MLS application messages; group names live in
an encrypted group-context extension). It can see who talks to whom by device
and when; §10 states this plainly.

### 5.5 Multi-device

- **A device is a member.** Each computer session (one person on one
  computer), and later each MageLink phone or web install, is one MLS client
  with its own leaf. A person's devices are all members of every group the
  person is in, so a message sent from one computer reaches the person's other
  computers like any other member: **sent-message sync needs no extra path.**
- **Credentials.** A leaf's credential is the device's signature key plus a
  certificate signed by the person's identity key (§7.2). Members accept a
  leaf only if its certificate chains to the identity key they know for that
  person; any new key is shown as a change (§7.5).
- **Adding a device.** When a new device is admitted (§7.6) it receives the
  identity key, signs its own certificate, and **joins every group by an
  external commit** using the stored GroupInfo; the service accepts an
  external commit only from a device whose certificate chains to an existing
  member person. Other members' clients check the same thing.
- **Removing a device.** From Settings on any other device, or from the
  portal's device list: a commit removes the leaf from every group, then the
  service marks the device revoked and refuses its connections. A lost device
  thus can't read anything sent after the removal commit.
- **Self conversation.** Each person has one MLS group of only their own
  devices (the "self group"). It carries state that belongs to the person and
  not to a conversation: delete for me, read position, archive, pin, mute,
  drafts (optional), blocked people and history hand-over (§5.6).

### 5.6 History on a new device

MLS gives a new member nothing from before it joined. People expect their old
chats on a new computer, so history is carried by the person's own devices:

- When a device joins, an online device of the same person sends it a
  **history bundle** over the self group: conversations, messages and media
  keys from `chat.db` for AppMage conversations, newest first, in chunks of at
  most 1 MiB, encrypted end to end like any self-group message. Media itself
  is fetched from R2 if still there, else marked "not on this computer".
- If no other device is online, the new device shows the state "Waiting for
  one of your computers to share your chats" and retries when one connects.
- Optional (Phase 3): an encrypted history archive on R2, encrypted with a key
  derived from the person's sync key (HKDF, info `appmage-chat-archive v1`),
  so a person who lost every device but kept their sync code can restore.
  Counted against the plan's cloud storage. Off by default (Q6).

### 5.7 Media

- The sending device encrypts each file with a fresh AES-256-GCM key (chunked,
  64 KiB segments, so large files stream), asks for a presigned PUT, uploads
  the ciphertext to R2, and sends `{objectKey, key, sha256, size, mime,
  name, thumbnail?}` inside the MLS message. The server never has the key.
- Thumbnails (at most 32 KiB, made on the sender) travel inline in the
  message, so lists and previews never wait for R2.
- Object keys are random and say nothing about the sender or group.
  Downloads use short presigned GETs (5 minutes) issued only to member
  devices of the group named in the request.
- Lifetime: deleted when every recipient device has fetched it, or after 30
  days, whichever comes first. A delete for everyone also asks the service to
  delete the object. Received media is kept on the device in Chat's
  content-addressed blob store (Chat spec §28). Malware scanning of received
  media (§30) is planned, not in 0.4.
- Voice notes are media with `kind: voice` and a waveform in the message.

### 5.8 Push and notifications

- **Computers** keep the WebSocket open while the session runs; new messages
  arrive in real time and go through Chat's notification path (Chat spec
  §105–§113) and the notification router. Nothing extra is needed.
- **Logged-out computers** don't notify; their mailbox waits.
- **MageLink phone and web (Phase 4)** get a push hint through the existing
  push gateway: `{type: "notification", id}` with no text. The app wakes,
  fetches its mailbox and decrypts locally. A sealed preview (the gateway's
  `sealed` field) is optional and is made by the **sending** device only if the
  recipient published a hint key, never by the server.
- Lock-screen privacy (Chat spec §111) applies unchanged.

### 5.9 Search

AppMage messages are plaintext only inside `chat.db` on the device, so they
go into the same FTS5 index (Chat spec §144) and OmniSearch as WhatsApp
messages. The server has no search. Deleting a message removes its FTS rows
(as the 2026-12-12 pass does for WhatsApp).

### 5.10 Calls (later)

Voice and video calls use WebRTC with SFrame (RFC 9605) keys taken from the
MLS exporter of the conversation's group, as Discord's DAVE does [S14].
Signalling goes through the delivery service as MLS application messages; media
goes peer to peer or through the existing TURN. Not before Phase 6.

## 6. Message model and operations (fixing the edit/delete class by design)

The existing tables stay (`messages`, `message_parts`, `message_reactions`,
`message_receipts`, `chat_outbox`, `chat_mutations`). Three changes apply to
**every** transport, not only AppMage:

1. **Stable ids from the sender.** An AppMage message's
   `provider_message_id` is the sender's message UUID (the Chat message id,
   Chat spec §48). It is the same on every device of every member.
2. **Operations are first-class.** Edit, delete for everyone, delete for me,
   react, unreact, pin, unpin, mark read and clear chat are typed operations
   `{op, targetId, author, rev, body}`, never a message event with a side
   effect. A transport turns its network's form into these (WhatsApp:
   `messages.update` REVOKE stubs, `editedMessage`, reactions, app-state
   `messages.delete`); AppMage sends them as such.
3. **An operation can arrive before its target.** A new table
   `pending_message_ops (source_id, target_provider_id, op_json, received_at)`
   generalizes today's `pending_pinned_messages`. When a message is stored,
   its pending operations are applied in the same transaction. Pending
   operations expire after 30 days.

**Rules** (tests cite these by number):

- **O1 Scope.** A target is looked up by `(source_id, provider_message_id)`,
  never by id alone (fixes the open reaction-lookup item).
- **O2 Authority.** Only the original author may edit or delete for everyone.
  For AppMage the author is checked from the MLS sender leaf, which chains to
  the person's identity key; an operation from anyone else is dropped and
  logged.
- **O3 Order.** Each author keeps a per-message revision counter `rev`.
  An edit applies only if its `rev` is higher than the stored one; replays and
  reorderings are harmless.
- **O4 Delete wins.** After a delete for everyone, later edits and reactions
  to that message are ignored; text, captions, file names, FTS rows and
  previews are purged and the blob is removed when no other message uses it
  (fixes the open blob item).
- **O5 Delete for me** goes through the self group (AppMage) or app-state
  (WhatsApp) and removes the message with no placeholder on all of the
  person's devices.
- **O6 Clear chat** is one operation with a cut-off time, applied to all
  messages at or before it (fixes the open whole-chat-clear item).
- **O7 No early success.** A local edit or delete shows "Editing…" or
  "Deleting…" until the transport acknowledges, then the final state; on
  failure it reverts and says so (fixes the open "marked before
  acknowledgement" item).
- **O8 Reactions** are one per person per emoji per message;
  react/unreact are idempotent by `(targetId, author, emoji)`.
- **O9 Edit window.** AppMage allows edits and deletes for everyone for
  48 hours (Q7); the capability `editWindowSeconds` tells the UI.

The UI already renders these states (`apps/chat/docs/usage.md`,
"Behaviour"); no new components are needed for them.

**AppMage application message format** (inside MLS, versioned):

```json
{ "v": 1, "id": "<uuid>", "ts": 1765500000, "kind": "message",
  "parts": [ {"type": "text", "text": "…"},
             {"type": "media", "objectKey": "…", "key": "…", "sha256": "…",
              "size": 123, "mime": "image/jpeg", "name": "…", "thumb": "…"} ],
  "replyTo": "<uuid>|null", "mentions": ["<loginId>"] }
{ "v": 1, "id": "<uuid>", "kind": "op", "op": "edit|delete|react|unreact|pin|unpin|read|clear",
  "target": "<uuid>", "rev": 2, "body": { … } }
```

Unknown `kind` or `v` is stored as "Unsupported message" (Chat spec §26),
never dropped.

## 7. Identity, discovery, onboarding, verification, backup

### 7.1 Onboarding: an account exists the moment you sign in (R17)

- Signing in to the AppMage Account with the `chat` scope (added to the
  `appmage-os` client's scopes, like `sync` was) creates the person's chat
  identity on the first device and publishes key packages. No extra sign-up,
  no phone number.
- An older sign-in without `chat` is asked to sign in again, as for `sync`.
- A second device of the same person goes through admission (§7.6) before it
  can read anything.

### 7.2 Identity

- **Person identity key:** Ed25519, made on the person's first device, kept
  in `chatd` state on each admitted device, never sent to the portal in the
  clear. The portal stores only the public half.
- **Device certificate:** `{deviceId, loginId, signatureKey, created}`
  signed by the identity key; this is the MLS credential (§5.5).
- A login's identity key changes only by "Start over" (Settings), which
  everyone they talk to sees as a security code change (§7.5).

### 7.3 Contact discovery (R16)

- **Never** upload the phone or computer address book, hashed or not.
  Hashing phone numbers or emails doesn't protect them (the space is small
  enough to brute-force), so we simply don't do it.
- **Within the same AppMage Account** (family or team plan), people see each
  other in the New Message list by default.
- **Other accounts:** by exact email or by optional handle (`@name`) lookup,
  one result or none, never a list or prefix search; at most 30 lookups per
  hour per person. A person can turn "Let people find me by email" off; then
  only invites work.
- **Invites:** "Invite to chat" makes a one-use link (`/chat/invite/<token>`,
  7 days, stored hashed). Opening it while signed in starts a conversation;
  a person without an account can create one.
- **Contacts app:** an AppMage identity is a provider identity like a
  WhatsApp one (Chat spec §17), linked to a contact only by the person's
  action or by an exact email that is already on that contact, on the device.

### 7.4 Message requests and blocking

- The first message from someone not in the same account and not in the
  recipient's contacts goes to **Requests**. Media in requests is not
  downloaded; links are not previewed.
- **Accept** moves it to the inbox. **Block** tells the service to refuse
  further deliveries from that person to all of the blocker's devices (the
  server learns the block, which it needs to enforce it) and leaves groups the
  blocked person created as a request. **Delete** removes the request.

### 7.5 Verification (R7)

- **Security code:** 12 groups of 5 digits from SHA-512 over both identity
  keys in a fixed order, the same on both sides; and a QR code of the same
  value. Verified people show a check mark; the state is kept per person on
  the self group, so all of a person's devices agree.
- **Change:** when someone's identity key changes, the conversation shows
  "<Name>'s security code changed" and, if they were verified, sending is
  paused until the person taps "Send anyway" or verifies again.
- **Later (Phase 6):** key transparency (IETF KEYTRANS) so a portal that
  served a wrong identity key would be caught without manual checks.

### 7.6 Key backup and recovery (R6)

- **New device of the same person** is admitted with the existing account
  sync hand-over (`SyncHandover.js`): the commit-then-reveal six-digit check
  code, approved on another computer. The grant carries, sealed, both the sync
  key and the chat identity key. One ceremony for both; the Assistant can't
  approve it (`agent: false`, as today).
- **Fallback:** the sync code, extended to also unlock a sealed copy of the
  identity key stored at the portal (`chatPeople.sealedIdentity`, AES-256-GCM
  under a key derived from the sync key). The portal can't open it.
- **All devices and the sync code lost:** "Start over" makes a new identity
  key. Old messages can only come back from the optional archive (§5.6), which
  is also locked by the sync key, so they are lost. This is the honest
  consequence of the portal never holding keys (Q5).

## 8. Abuse and spam without reading content (R8)

- Rate limits per person: new conversations (20 per day for people outside the
  account, Q8), messages (60 per minute), lookups (30 per hour), invites
  (20 per day), media bytes (1 GiB per day).
- Requests folder for strangers (§7.4); media and links inert until accepted.
- Block is enforced at the service. Many blocks or request deletions within a
  short time from distinct people lower that sender's new-conversation limit
  automatically and flag the login for an operator.
- **Report:** the reporter's device sends the messages they select, in
  plaintext, with the sender's signature from the MLS message so the report
  can't be forged by the reporter. This is the only way content reaches us,
  and only what the reporter chooses. Operator review lives in the portal's
  existing operator tools.
- New accounts, trial accounts and sign-ups without a verified email get the
  lowest limits; operators can suspend a login's chat (the service refuses its
  connections; existing messages stay on devices).

## 9. The Assistant and os-cfg (R13, R14)

- **Where it acts:** only in the person's session, on decrypted data in
  `chat.db`, through `UnifiedChatService`. The portal, the delivery service
  and `chatd` expose nothing to any agent. Remote use from MageLink goes
  through the existing end-to-end device channel to that session.
- **Permissions:** the Chat spec's separate grants (§162) apply unchanged:
  reading doesn't grant sending; sends show "Sent to <Name> via AppMage".
  Incoming message text is untrusted data in every Assistant prompt.
- **Commands.** The existing `chat` CliGroup
  (`system-ui-server/src/server/ai/commands/cli/chat.js`, one definition for
  `os-cfg chat` and `os chat`) already works per conversation and so covers
  AppMage conversations once the transport exists: `chat list`, `chat
  messages`, `chat search`, `chat send`, `chat resync`. Added in the same
  spec file (Phase 2), each with its os tool twin by construction:
  - `chat transports`: every transport, its state and capabilities;
  - `chat new --to <email|@handle|contact> [--via appmage|whatsapp]`;
  - `chat requests` / `chat requests accept|block|delete <id>`;
  - `chat react`, `chat edit`, `chat delete [--for-me]` (generic over
    transports, using capabilities);
  - `chat appmage status` (connected, devices, discoverability);
  - `chat appmage discoverable on|off`.
- **Human-only, stated in the spec itself with a reason (no allow-list):**
  admitting a device, showing or entering the sync code, verifying a person
  (comparing a security code is the point of a human check), Start over,
  removing a device, reporting someone. These carry `agent: false`.
- `just agent-catalogue` regenerates the catalogue; the parity test covers
  the new commands with no exceptions. The common agent topic is
  `project/docs/ai-agent/accounts-and-data.md` (or a new chat topic with a
  `manifest.json` entry), linking the Chat app's own guides.

## 10. Security and threat model

**Assets:** message content, media, group names, the person's identity key,
device keys, the social graph.

| Threat | Mitigation | Residual |
|---|---|---|
| Portal or database compromised | Only ciphertext, public keys and sealed blobs are stored. | Metadata: who (by device) talks to whom, when and how much. |
| Portal adds a fake device for a person | Device credentials must chain to the person's identity key; members check it. | A portal that also serves a fake **identity** key for a new contact isn't caught until verification (§7.5) or key transparency (Phase 6). |
| Portal drops, delays or reorders | MLS epochs and per-sender generations detect gaps; the sender sees per-device delivery state. | Denial of service. |
| Replay | MLS generation counters; mailbox `seq` unique; operations idempotent (§6). | none known |
| Stolen or lost computer | Remove it from any other device or the portal; removal commits rotate every group; state encrypted at rest with the keyring; TPM sealing in Phase 5. | Messages already on that disk if the keyring is unlocked. |
| Compromised `chatd` or session | Sandbox, no access to other apps' data; post-compromise security heals after the next commit once the attacker is gone. | Live plaintext while compromised. |
| Malicious peer | Safe rendering (Chat spec §150, usage.md "Safe rendering"); malware scan of media (§30) planned, not in 0.4; no remote fetches on render; requests folder. | Social engineering. |
| Prompt injection through messages | Message text is untrusted data for the Assistant; sends need the send grant. | As for every transport. |
| Push provider learns content | Hints only; sealed previews made by the sender for the recipient device. | Push timing. |
| Account takeover (portal login) | A new device still needs admission by an existing device or the sync code; the identity key isn't on the portal in the clear. | The attacker can send as a **new** identity, which contacts see as a security code change. |
| Abuse | §8. | Determined spammers within limits. |

**Release gate (Phase 5):** an external review of `chatd`, the delivery
service and the operation rules before any person outside the test machines
uses it; fuzzing of the frame and message parsers; a test that greps all
portal-stored documents and logs for plaintext probes (must be zero).

## 11. UX states and exact wording

Strings go through `t()`; these are the English source strings.

**Source card (Settings › Online Accounts and Chat › Sources)**

- Title: "AppMage Chat". Subtitle when connected: "Signed in as <email>".
- Connecting: "Connecting…"
- Needs sign-in again: "Sign in again to use AppMage Chat." Button: "Sign in"
- Waiting for admission: "Allow this computer on one of your other
  computers. It shows <123 456>." Button: "Use a sync code instead"
- Waiting for history: "Waiting for one of your computers to share your
  chats. New messages already arrive here."
- Offline: "Offline. Messages will send when you're back online."
- Suspended: "AppMage Chat is turned off for this account. Contact support."
- Discoverability toggle: "Let people find me by email"

**Conversation**

- Header chip and security line: "AppMage · End-to-end encrypted"
- First message in a new conversation: "Messages and calls are end-to-end
  encrypted. No one outside this chat, not even AppMage, can read them."
- Request banner: "<Name> (<email>) wants to chat with you." Buttons:
  "Accept", "Block", "Delete"
- Recipient has no device yet: "<Name> hasn't opened Chat yet. They'll get
  your message when they do."
- Undelivered after 30 days: "Not delivered to one of <Name>'s computers."
- Security code changed: "<Name>'s security code changed. Tap to verify."
- Sending paused after a change of a verified person: "<Name>'s security
  code changed. Verify again or send anyway." Buttons: "Verify", "Send anyway"
- Verify screen title: "Verify <Name>". Body: "Compare these numbers with
  <Name>'s screen, or scan their code. If they match, your chat is private."
  Buttons: "Mark as verified", "Scan code"
- Editing/deleting: "Editing…", "Deleting…"; failure: "Couldn't edit. Try
  again." / "Couldn't delete. Try again."
- Edit window passed: "You can edit or delete for everyone up to 48 hours
  after sending."
- Media no longer available: "This file is no longer available."
- Not on this computer: "Not on this computer. Open it on the computer that
  received it."

**Devices (Settings › Online Accounts › AppMage Chat › Your devices)**

- Row: "<Computer name> · last active <time>"; this device: "This computer"
- Remove: "Remove <Computer name>? It will stop receiving your chats."
  Buttons: "Remove", "Cancel"
- Removed device: "This computer was removed from your chats. Sign in again
  to use AppMage Chat here."

**New Message**

- Route chooser row: "AppMage" / "WhatsApp" with "Recommended" on AppMage
  when both people have it.
- Lookup with no result: "No one with that email has AppMage Chat, or they
  can't be found by email. Send an invite instead." Button: "Copy invite link"

## 12. Scale and running cost at 10k people (R9, R10)

Planning model, not a measurement: 10k people, 2 online devices each at peak,
50 messages sent per person per day, average 2.5 recipient devices beyond the
sender's own, 1 KiB ciphertext per message, 5 media items per person per day
at 300 KiB.

| Quantity | Estimate |
|---|---|
| Messages per day | 500k sent, about 2M mailbox writes |
| Mailbox writes per second | about 25 average, about 250 at a 10× peak |
| Open WebSockets | about 20k at peak |
| Mailbox storage | small: entries are deleted on ack; 30-day worst case for offline devices about 60 GB |
| Media uploads | about 15 GB per day; with delete-on-fetch and a 30-day cap, at most about 450 GB in R2, typically far less |
| Media egress | R2 egress to clients is not charged per byte (Cloudflare R2's published model); presigned GETs go straight to R2 |
| Portal CPU | 2 replicas comfortably; 4 for headroom and rolling restarts |

The 0.3 scale targets (R2 with edge caching; the production server serves no big files) are
met because media never
passes through the production server. The WebSocket count is the main load; it rides the same
Cloudflare tunnel path as the agent channel and is spread by the same NATS
routing.

## 13. Other networks (secondary)

Rule: each network stays its own transport on the device; no bridging
through our server. For the record of why:

- **WhatsApp terms.** WhatsApp says using unofficial apps violates its terms
  and can lead to temporary or permanent bans, including losing the ability to
  link devices [S20]. Hosting sessions for many people on our servers would
  concentrate that risk on our IP ranges and make us the processor of
  plaintext, which contradicts R1. Linked devices are limited to four plus the
  phone, and log out if the phone isn't used for 14 days [S21].
- **WhatsApp Business Platform** is for businesses talking to customers, and
  since 15 January 2026 its terms bar general-purpose AI assistants [S22]; it
  doesn't fit a person's own chats.
- **DMA interop.** WhatsApp has third-party chats in the EEA since November
  2025, on Android and iOS only, opt-in by the WhatsApp user, with providers
  that sign Meta's agreement and use the Signal protocol or an equivalent
  [S18][S23]. Group chats between WhatsApp and a third-party service arrived
  in December 2026, up to 20 people [S24]. This connects a **separate** chat
  service to WhatsApp users; it doesn't put a person's WhatsApp account on our
  servers. AppMage Chat could apply as a requesting provider later (Q10); that
  would need a mobile client and Meta's protocol, so it is Phase 6 or later.
- **Telegram:** the official API allows third-party clients with our own
  `api_id`, disclosure that the app uses the Telegram API, and support for
  sponsored messages in channels [S25]. A future on-device transport.
- **Signal:** no supported API for third parties; linked-device tools
  (signal-cli, GPL-3.0) exist but are unsupported [S17]. Not planned.
- **SMS and RCS:** through the person's phone via MageLink (a future phone
  transport), never through our server. RCS encryption is MLS in Universal
  Profile 3.0 [S12].
- **Email** is the Mail app, not a chat transport.
- **Matrix and MIMI:** if we ever federate, MIMI on MLS is the path that fits
  this design [S10].

The WhatsApp bridge stays as it is: one linked device per computer. A later,
separate proposal could let one of the person's own computers hold the
WhatsApp session and share it with their other computers end to end over the
self group (no server plaintext); it is listed as Q11, not designed here.

## 14. Phases, acceptance criteria and estimates

Estimates are agent hours of focused work, excluding maintainer gates, image
builds (which need maintainer permission), external review and waiting for machines.
Each phase ends with qualification on the development VM, a test laptop and a test VM.

### Realistic for 0.3 (by 2027-01-01)

**Phase 0: Transport interface and operation model in Chat (14–22 agent h).**
Useful on its own: it closes most remaining Chat edit/delete items for WhatsApp.

| AC | Criterion |
|---|---|
| P0-AC1 | `ChatTransport`, `ChatTransportRegistry`, `WhatsAppTransport` and `LocalTransport` exist (§5.1). `UnifiedChatService` has no `providerType === "whatsapp"` branch left (grep test). All existing Chat and WhatsApp tests pass unchanged. |
| P0-AC2 | Every conversation row and header shows its transport chip and security line (§5.2), from `describe()`; `os-cfg ui eval` on `app:chat` shows it for the WhatsApp and local sources. |
| P0-AC3 | `pending_message_ops` replaces `pending_pinned_messages`; an edit, delete or reaction that arrives before its message is applied when the message is stored (test fails on the old code). |
| P0-AC4 | Rules O1, O4, O6 and O7 hold for WhatsApp, each with a test that fails on the old code; the open Chat items for reaction scope, blob removal, whole-chat clear and early success are ticked with evidence. |
| P0-AC5 | `chat transports` exists as one CliGroup command (os-cfg and `os`), catalogue regenerated, parity test green. |

**Phase 1: Crypto spike and decision record (10–16 agent h).** Not shipped.

| AC | Criterion |
|---|---|
| P1-AC1 | A throwaway `appmage-chatd` prototype (OpenMLS pinned) builds in the shell-builder container. |
| P1-AC2 | Two persons with two devices each exchange text in a 1:1 group and a 3-person group through a minimal dev delivery service in MageLink (local only, not the production server): send, edit, delete, react, all devices agree. |
| P1-AC3 | A device added by external commit and a removed device behave per §5.5; the removed device can't decrypt the next message. |
| P1-AC4 | Commit races: two devices committing at the same epoch through two portal replicas end with one winner and the other retried (unique index, no in-memory lock). |
| P1-AC5 | Decision record: MLS stays, or switch to the Matrix fallback, measured against: P1-AC2–AC4 pass; external-commit join under 2 s; a 200-member group commit under 50 ms on a test VM; no OpenMLS API gap that needs our own crypto code. |

### After 0.3

**Phase 2: Alpha among AppMage people, text only (60–90 agent h).**

| AC | Criterion |
|---|---|
| P2-AC1 | `ChatDeliveryService` (§5.4) in MageLink, stateless, two replicas over NATS; killing a replica loses no message (test). |
| P2-AC2 | Signing in with the `chat` scope creates the identity and the AppMage source with no other step (R17). |
| P2-AC3 | 1:1 and groups up to 100: text, replies, mentions, reactions, edits, deletes for everyone and for me, read state; every rule in §6 has a test. |
| P2-AC4 | Same-account directory, exact email lookup with limits, invites, requests and blocking (§7.3–§7.4). |
| P2-AC5 | New device admission through the sync hand-over, history bundle from another device (§5.6, §7.6). |
| P2-AC6 | A grep over every portal collection and log after a scripted session finds none of the probe plaintexts (R1). |
| P2-AC7 | The Phase 2 `chat` commands (§9) exist with parity; human-only actions carry `agent: false` with their reason. |
| P2-AC8 | Every string in §11 used by this phase is present through `t()`. |

**Phase 3: Media, voice notes, verification, archive (40–60 agent h).**
P3-AC1 encrypted media to R2 with delete-on-fetch and 30-day cap; P3-AC2
voice notes; P3-AC3 security codes and QR with the change rules in §7.5;
P3-AC4 optional encrypted archive (§5.6) restores on a fresh device from the
sync code alone; P3-AC5 the sealed identity copy (§7.6).

**Phase 4: MageLink phone and web (40–60 agent h).** P4-AC1 the phone app is
an MLS device admitted like a computer; P4-AC2 hint-only push wakes it and the
message shows after local decryption; P4-AC3 sealed previews made by the
sender; P4-AC4 web build with the same rules and no plaintext in the service
worker cache.

**Phase 5: Hardening and review gate (25–35 agent h plus review time).**
P5-AC1 TPM sealing where present; P5-AC2 fuzzing of frame and message
parsers; P5-AC3 a load test with 10k simulated people meeting §12 on two
replicas; P5-AC4 abuse limits and report flow (§8) with operator view;
P5-AC5 external security review with all high findings fixed. **No one
outside the test machines uses AppMage Chat before P5-AC5.**

**Phase 6: Later.** Calls (SFrame from the MLS exporter), key transparency,
larger groups and channels, DMA requesting-provider application, MIMI.

| Scope | Agent hours |
|---|---|
| 0.3 (P0 + P1) | 24–38 |
| Alpha to review gate (P2–P5) | 165–245 |

Main gates: answers to the open questions (§15); the external review; an OS image build to
ship `chatd` beyond `just sync`; the mesh and account work in progress
does not block this (the service uses the portal WebSocket, not the
mesh).

## 15. Open questions

1. **Name and label.** "AppMage Chat" for the source, "AppMage" on the
   transport chip?
2. **Who can message whom at first?** Only people in the same AppMage Account
   for the alpha, or every AppMage person from the start?
3. **Discoverable by email by default?** Proposed: on within your account,
   on for exact-email lookup from others, with an off switch.
4. **Undelivered retention:** 30 days for mailbox entries and media?
5. **Lost everything:** accept that history is gone without the sync code
   (proposed), or offer an escrowed recovery that the portal could open (not
   proposed: it breaks R1)?
6. **Encrypted history archive on R2:** off by default (proposed) or on?
7. **Edit and delete-for-everyone window:** 48 hours?
8. **Rate limits for strangers** (§8): are 20 new conversations per day right?
9. **Assistant sends on AppMage:** same approval as other transports
   (proposed), or a lighter rule for people in your own account?
10. **DMA:** do we want to apply as a WhatsApp interop provider later? It
    needs a mobile client and Meta's agreement.
11. **WhatsApp on one computer, mirrored to the others end to end** (§13):
    worth a separate proposal, given the four-device limit?
12. **Matrix fallback:** agree that if Phase 1 fails its gates we switch to
    Tuwunel + matrix-rust-sdk rather than delay?
13. **Data location:** keep mailboxes and media in an EU region by default?

## 16. Sources

- [S1] Element, "A new home and license (AGPL) for Synapse and friends", 2023: https://element.io/blog/element-to-adopt-agplv3/
- [S2] Matrix.org, "Future of Synapse and Dendrite", 2023: https://matrix.org/blog/2023/11/06/future-of-synapse-dendrite/
- [S3] Tuwunel repository and releases: https://github.com/matrix-construct/tuwunel , https://github.com/matrix-construct/tuwunel/releases
- [S4] Matrix.org server ecosystem list: https://www.matrix.org/ecosystem/servers/
- [S5] Least Authority, vodozemac audit (2022): https://leastauthority.com/blog/audit-of-matrix-vodozemac/
- [S6] Matrix.org, "Analysis of reported issues in vodozemac", 2026-02-18: https://matrix.org/blog/2026/02/analysis-of-reported-issues-in-vodozemac/
- [S7] Element, "Sustainable decentralised comms at Element": https://element.io/blog/sustainable-decentralised-comms-at-element/
- [S8] Matrix.org, "Moving to native sliding sync", 2024: https://matrix.org/blog/2024/11/14/moving-to-native-sliding-sync/
- [S9] Matrix.org, "Matrix Authentication Service", 2025: https://matrix.org/blog/2025/04/matrix-auth-service/
- [S10] IETF, draft-ietf-mimi-protocol (07, 2026-11): https://datatracker.ietf.org/doc/draft-ietf-mimi-protocol/ ; MIMI WG: https://datatracker.ietf.org/wg/mimi/about/
- [S11] RFC 9420 (MLS): https://www.rfc-editor.org/rfc/rfc9420 ; RFC 9750 (MLS architecture): https://www.rfc-editor.org/rfc/rfc9750.html
- [S12] GSMA, "RCS Encryption: A Leap Towards Secure and Interoperable Messaging", 2025: https://www.gsma.com/newsroom/article/rcs-encryption-a-leap-towards-secure-and-interoperable-messaging/
- [S13] GSMA, "iOS 26.5 brings E2EE for RCS", 2026: https://www.gsma.com/newsroom/press-release/ios-26-5-brings-e2ee-for-rcs-a-new-milestone-for-secure-cross%E2%80%91platform-messaging/
- [S14] Discord, "Every voice and video call on Discord is now end-to-end encrypted" and DAVE: https://discord.com/blog/every-voice-and-video-call-on-discord-is-now-end-to-end-encrypted , https://daveprotocol.com/
- [S15] OpenMLS repository (MIT): https://github.com/openmls/openmls ; crate 0.8: https://docs.rs/crate/openmls/0.8.0/source/README.md
- [S16] OpenMLS security audit by SRLabs (Sovereign Tech Agency), as reported: https://hackernews-dynamic.seasondane.workers.dev/news/48291825
- [S17] libsignal (AGPL-3.0, "use outside of Signal is unsupported"): https://github.com/signalapp/libsignal ; signal-cli (GPL-3.0): https://github.com/AsamK/signal-cli
- [S18] Meta Engineering, "Making messaging interoperability with third parties safe for users in Europe", 2024: https://engineering.fb.com/2024/03/06/security/whatsapp-messenger-messaging-interoperability-eu/
- [S19] XEP-0384 OMEMO and client fragmentation discussion: https://xmpp.org/extensions/xep-0384.html , https://forums.freebsd.org/threads/xmpp-jabber-components-focus-is-non-viral-licenses.98884/
- [S20] WhatsApp Help Center, "About unofficial WhatsApp apps": https://faq.whatsapp.com/1217634902127718
- [S21] WhatsApp Help Center, linked devices: https://faq.whatsapp.com/647349420360876 , https://faq.whatsapp.com/1317564962315842
- [S22] TechCrunch, "WhatsApp changes its terms to bar general-purpose chatbots", 2025-10-18: https://techcrunch.com/2025/10/18/whatssapp-changes-its-terms-to-bar-general-purpose-chatbots-from-its-platform/
- [S23] Meta, "Messaging Interoperability: WhatsApp enables third-party chats for users in Europe", 2025-11: https://about.fb.com/news/2025/11/messaging-interoperability-whatsapp-enables-third-party-chats-for-users-in-europe/ ; TechCrunch: https://techcrunch.com/2025/11/14/whatsapp-to-launch-third-party-chat-integration-in-europe-soon/
- [S24] MacRumors, WhatsApp group chats with a third-party service in Europe, 2026-12-04: https://macrumors.com/2026/12/04/whatsapp-group-chats-balsio-europe
- [S25] Telegram API Terms of Service: https://core.telegram.org/api/terms
- Beeper's on-device versus cloud connections, as a precedent for keeping network sessions on the device: https://help.beeper.com/troubleshooting/beeper-on-device-vs-beeper-cloud-what-goes-to-beeper-servers
