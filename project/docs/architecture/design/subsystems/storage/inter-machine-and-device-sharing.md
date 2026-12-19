---
title: "Sharing between machines and devices: folders, files and clipboard"
description: "Design for per-folder file sharing and clipboard sharing between a person's AppMageOS machines and their MageLink phones and browsers: identity and authorization at the serving machine, WebDAV served as the Linux user, Files Network section, Settings › Sharing, the MageLink Share module, Assistant commands, degradation, systemd-homed limits, threat model, audit and a phased plan."
guide: architecture
version: 0.1.0
last_updated: 2026-12-19
maturity: planned
tags: [sharing, files, clipboard, supernet, mesh, magelink, webdav, rclone, security, assistant]
---

# Sharing between machines and devices

The goal is file and clipboard sharing between a person's AppMageOS machines and their devices
(MageLink phones and browsers). It should feel like the old Windows "network places", but
seamless: no addresses or passwords to type, and nothing shared unless the person chose it. The
person sees and controls who is connected.

This is a **spec only**. Nothing here is built yet unless it is marked as existing. The phases and
tasks are in §14.

Requirements taken as fixed (2026-12-08):

1. Shares are **per folder** and only the folders the person picks. A home is never shared by
   default. Each share is **read-only** or **read-write**.
2. **Who:** "everyone on the account" for now. Per-person shares are allowed where the portal can
   tell people apart (§5.4 lists what exists and what is missing).
3. **Machines:** access works when the **login name matches** across machines on the same AppMage
   account. Files are served **as that Linux user**, so the kernel enforces "only what the user can
   access".
4. **Devices:** only the person who connected the device can use it. MageLink gets a **Share**
   module (send and receive clipboard, upload and download files). AppMageOS shows the same.
5. **Files:** other online computers and devices appear in a **Network** section. Browsing,
   dragging and opening in place work.
6. **systemd-homed:** a home is unavailable while its user is logged out. This design specifies how
   that shows up and lists the options without picking one (§11).
7. **Graceful degradation everywhere** (§10).
8. **Security is paramount** (§12, §13).
9. **Settings › Sharing** holds the controls.
10. **The Assistant** can do everything a person can, with the right risk classes (§9).

---

## 1. What exists (reuse) and what is new

### 1.1 Reused as is or extended

| Piece | Where | Used for |
|---|---|---|
| Supernet (the AppMage mesh) status, peers, direct or relayed | `system-ui-server/src/server/services/OSSupernet.js` (`getStatus().supernet`, the mesh spec §7.6 object), `MeshRpc.peers`, `helpers/account-devices.js` (`meshPeerIndex`, `meshLink`) | The fast path between machines, plus the "Direct / Relayed" label |
| Portal URL rule | `OSSupernet.getPortalUrl()` (only resolver; `project/docs/architecture/specs/osportal-url-resolution.md`) | Every portal call here gets the URL from it or is handed it |
| Machine agent link to OSPortalAgentManager (outbound WSS) | `services/AgentConnectionService.js`, `apps/machine-agent/` | Control frames, revocation notices, relay fallback |
| Device channel: E2E encrypted, WebRTC first, relay as last resort | `ai/remote/MachineChannel.js`, `DeviceChannelCrypto.js`, `DeviceChannelRouter.js`, `RemoteAssistantBridge.js`, `RemoteAssistantAllowList.js`; protocol in `agent-connection-protocol.md` "Device Channel" | The device transport for the Share module and the fallback transport between machines |
| Device sign-in, per-device keys, portal-signed tickets, machine trust list, consent prompt, signed revocation | Portal `services/devices/DeviceRegistry.js` (`issueTicket`), `services/oauth/` (DPoP); OS `devices/trust/DeviceTrust.js`, `device-proofs.js` (`TICKET_CAPABILITIES`), `DeviceTrustService`, `DeviceTrustRpc` | Device identity and the "only the person who connected it" rule |
| Who may reach a machine and as which OS user | Portal `services/account/machine-access.js` (`machineAccess`, `assignedUserIds`), `services/account/remote-login.js` (`remoteLogins`, `remoteLoginUsernames`, `osUser` per portal person) | Maps portal people to OS user names per machine; used for the name and person check (§5) |
| Account people and roles | Portal `services/account/AccountMembers.js` (`ospOsUsers`, roles `subscription-admin`, `user`), `AccountMembersRpc` | The "who" list for per-person shares |
| Account machine list in the account scope | Portal `MachineRpc.list`, filtered by `machineAccess` | Which computers appear in Files › Network |
| Devices projection and Quick Settings tile | `helpers/account-devices.js` (`projectAccountDevices`), `AppMageAccountRpc.devices`, `desktop-shell/.../overlays/QuickAccountDevices.js` | The device list that gains Share actions |
| Copied-text sync between machines (opt-in, E2E, 3 min, never password-manager copies) | `services/AccountSyncService.js`, `sync/`; spec `project/docs/architecture/specs/account-sync.md` | "Follow me" clipboard. Kept, not replaced |
| Clipboard history and read/write | `rpc/ClipboardRpc.js`, `services/ClipboardService.js` | Reading and writing the local clipboard for "send / get clipboard" |
| rclone FUSE mounts per user, root-owned desired state, systemd template, VFS cache, error classification | `mkosi.extra/usr/lib/appmage/appmage-storage-drive`, `appmage-storage-drive@.service`, `appmage_storage_server/drives.py`, `worker_handlers.py` (`fuse-*` reasons) | The client mount for machine shares |
| Files places sidebar, cloud drives section, background copy and move with staging | `apps/files/src/client/components/FileSidebar.js`, `TaskRunnerService.js` + `helpers/background-file-transfer.js` | The Network section and drag-copy between machines |
| Typed firewall with a `supernet` zone | `appmage_dbus_server/firewall.py` | Opening the share port on the mesh interface only, from this account's peers only |
| Share sheet (`ShareService`, `ShareRpc`, "Send to my machine") | Spec `project/docs/architecture/design/subsystems/web-runtime/apps/share-sheet.md` | "Send to <device>" targets |
| Reverse connector capabilities `device.clipboard.*`, `device.files.*`, `device.share.*` | `magelink-connector-app.md` §8 (717, 718, 719) | The phone side of clipboard and files. This spec does not redefine them |
| Settings › Connected devices | `settings/.../panels/ConnectedDevicesPanel.js` | The device page grows a Share section |
| Approval router, risk classes, generated catalogue | `rpcMethod({risk, permission})`, `project/agent-contracts/generated/catalogue.json`, app commands per the app specification | Assistant commands |

### 1.2 New

| Piece | Kind | Summary |
|---|---|---|
| `appmage-share-gateway` | System service (own system user `appmage-share`) | The single authenticating and authorizing front door on every machine, both serving and client side. Speaks mTLS on the mesh, holds the machine sharing key, keeps the connection list and audit log, and chooses the transport |
| `appmage-share-serve` | User unit (runs as the Linux user) | `rclone serve webdav` over Unix sockets, one for read-only shares and one for read-write shares |
| Share store | Per-user file and machine policy | Folders, mode, who, clipboard allowance; machine on/off |
| Machine share tickets | Portal | Portal-signed ticket for machine A's user X to reach machine B as user X (§5.2) |
| `files` and `clipboard` ticket capabilities | Portal + OS | Added to `TICKET_CAPABILITIES` on both sides for devices |
| Machine sharing key | OS + portal machine record | Per machine, held by the gateway, published to the portal through the agent link |
| `ShareBridge` | Session service | Device-channel counterpart of `RemoteAssistantBridge` for Share frames |
| Network mount | Per-user rclone mount of the local gateway's client socket | `/run/appmage/network/<uid>` |
| `SharingRpc`, `os-cfg sharing`, Files and Settings app commands | RPC, CLI, app commands | UI and the Assistant |
| Settings › Sharing panel, device page Share section, Files Network section | UI | §7 |
| MageLink Share module | Portal / MageLink client | §8 |

---

## 2. Architecture

```
 machine A (client side)                                         machine B (serving side)
 ┌──────────────────────────────────────┐                ┌───────────────────────────────────────────┐
 │ Files ─► /run/appmage/network/<uid>  │                │  appmage-share-gateway  (appmage-share)    │
 │          (rclone mount, webdav client│                │   - mTLS on amesh0:7440, this account only │
 │           over unix socket)          │                │   - verifies ticket / session token        │
 │                │                      │                │   - share policy, who, mode, audit, list   │
 │                ▼  SO_PEERCRED = uid   │   mesh (direct │            │ unix socket, ACL for gateway  │
 │  appmage-share-gateway (client role) ─┼──or relayed)──►│            ▼                               │
 │   - gets a portal ticket for user X   │  TLS 1.3 mTLS  │  appmage-share-serve  (runs AS user X)     │
 │   - transport: mesh ▸ WebRTC ▸ relay  │                │   rclone serve webdav --read-only  (ro)    │
 └───────────────┬──────────────────────┘                │   rclone serve webdav             (rw)     │
                 │ agent link (WSS, outbound)            │            ▼                               │
                 ▼                                        │   the chosen folders, with X's permissions │
         OSPortal ─ OSPortalAgentManager ◄────────────────┤                                            │
          tickets, revocations, relay                     │  ShareBridge (session) ◄── device channel  │
                 ▲                                        └───────────────▲───────────────────────────┘
                 │ DPoP device token                                       │ E2E (WebRTC data channel,
          MageLink (phone / browser) ─────── device channel ───────────────┘  relay as last resort)
```

Principles:

- **One front door per machine.** Every request reaches the serving user's files only through the
  local `appmage-share-gateway`. That holds for a mesh peer, a WebRTC or relay tunnel from another
  machine, and a MageLink device through the `ShareBridge`. Authentication, authorization, audit,
  the connection list and Disconnect live in one place.
- **Files are served by a process running as the Linux user.** `appmage-share-serve` runs in the
  user's own systemd user manager. The kernel applies the user's permissions, ACLs and LSM rules.
  The gateway never opens a user file itself.
- **Nothing trusts the network.** The mesh is a transport, not an identity. Being on the
  mesh, even this account's, grants nothing (§12, T1).
- **The client side goes through its own gateway too.** The rclone mount on A talks to A's
  gateway over a Unix socket. The gateway learns the local user from `SO_PEERCRED`, so a user
  cannot ask for another user's name. It also holds the machine key, so the key never reaches a
  user process or a FUSE process, and it picks the transport.
- **Devices use the device channel.** Phones and browsers are not mesh peers (`magelink-connector-app.md`
  §6.1). Their Share frames ride the existing E2E device channel into the user's session
  (`ShareBridge`), which forwards them to the same gateway with the device's verified identity.

---

## 3. Protocol choice

### 3.1 Options considered (research 2026-12)

| Option | For | Against |
|---|---|---|
| **WebDAV over HTTPS, served by `rclone serve webdav` per user, mounted with `rclone mount` (webdav backend)** | rclone is already in the image (`mkosi.conf`) and already runs our Cloud Drive FUSE mounts (`appmage-storage-drive`), so it reuses the same VFS cache, error classification and Files section. `--read-only` exists. It can listen on a Unix socket (`--addr unix:///…`), where file permissions are the access control, so the process can run as the user behind our own authenticating gateway. The rclone webdav client has `--webdav-unix-socket` and `bearer_token_command`. HTTP is easy to authenticate per request, easy to tunnel over the device channel or relay, supports Range (resume) and HTTP/2, and works with a plain `fetch` in MageLink and the browser. | WebDAV locking is not a strong point (rclone does not document LOCK). Directory listings are chattier than SMB. Two rclone processes per user while shares are on |
| SFTP (OpenSSH `internal-sftp`, or `rclone serve sftp`) | Mature, strong crypto, rclone sftp client | sshd's identity model (authorized keys, OpenSSH certificates, PAM) is a second identity system next to tickets. A misconfigured `Match` block gives a shell. homed and sshd need extra care (keys in the user record, and the home must be active). No browser client. Tunnelling SSH over the device channel is harder than HTTP |
| SMB3 with ksmbd (in-kernel) or Samba | Native Windows and macOS clients, opportunistic locks, fast on LAN | ksmbd is network-facing code in the kernel and has had remotely reachable pre-auth memory-safety bugs (for example CVE-2022-47939, CVSS 10). Samba is large and keeps its own password database (`smbpasswd`) beside homed. NTLM/Kerberos does not fit portal tickets. No phone or browser client |
| NFSv4 | Fast | Per-user authentication needs Kerberos. Otherwise it trusts client UIDs. Not acceptable on a shared mesh |
| Taildrop-style push only (Tailscale: an HTTP PUT to a peer API over the already-encrypted link; own devices only) | Very simple send UX | Push only, no browsing or opening in place. Adopted as the **send semantics** on top of WebDAV (§6.4), not as the whole protocol |

### 3.2 Decision: WebDAV, rclone on both ends, our gateway in front

- **Serving:** `rclone serve webdav` runs **as the Linux user** in a user unit. There are two
  instances: `share-ro.sock` (`--read-only`) and `share-rw.sock`. Each serves a `combine` remote
  whose upstreams are that mode's shares (`<shareId>=<folder>`). Both listen on Unix sockets in
  `/run/appmage/sessions/<uid>/sharing/` (mode 0600, plus an ACL for `appmage-share`, as
  `device-channel.sock` grants `appmage-agent`). rclone's local backend does not follow symlinks by
  default (no `-L`), so a symlink inside a share cannot reach outside it. That stays on, and a test
  proves it.
- **Front door:** `appmage-share-gateway` terminates TLS 1.3 with **mutual authentication** by
  machine sharing keys (self-signed certificates whose keys are pinned through portal-signed
  tickets, §5.2). No public CA is involved. It checks the session token for every request, maps
  `/<shareId>/…` to the ro or rw socket by share policy, and forwards. A share's mode is enforced
  twice: by the gateway (method allow-list) and by rclone `--read-only`.
- **Client:** one `rclone mount` per logged-in user at `/run/appmage/network/<uid>`, pointed with
  `--webdav-unix-socket` at the **local** gateway's client socket. Cache: `--vfs-cache-mode writes`,
  short directory cache. It is started by root-owned desired state like `appmage-storage-drive@`
  (same `--allow-other`, `--uid/--gid`, 0700/0600 permissions, the same reasons on failure). The
  virtual tree is `/<machine name>/<share name>/…`.
- **Port:** TCP 7440 on the mesh interface (`amesh0`) only. The firewall `supernet` zone allows it only from
  the mesh IPs of this account's machines (refreshed from `MachineRpc.list`). Everything else on
  amesh0 to that port is dropped.
- **Why not one rclone per share:** two processes per user (ro, rw) bound the cost. A share change
  rewrites the `combine` config and restarts one instance (a second or two; open transfers on that
  instance are retried by the client VFS).

Sources: [rclone serve webdav](https://rclone.org/commands/rclone_serve_webdav/) (auth options,
`--read-only`, Unix socket "no authentication … file permissions", `--webdav-unix-socket`),
[Taildrop](https://tailscale.com/kb/1106/taildrop) and
[Taildrop was easy](https://tailscale.com/blog/2021-06-taildrop-was-easy) (push over the
encrypted peer link, own devices only).

---

## 4. Transports and when each is used

| Path | From → to | Used when | Shown as |
|---|---|---|---|
| Mesh direct | machine → machine | `MeshRpc.peers` path `direct` | "Direct" |
| Mesh relayed | machine → machine | `MeshRpc.peers` path `relayed` (an AppMage relay) | "Relayed" |
| WebRTC data channel | machine → machine, device → machine | Mesh down or peer missing; ICE finds direct or TURN (the device channel path) | "Direct" or "Relayed" by the selected ICE pair |
| Agent-manager relay | machine → machine, device → machine | Both above fail. Ciphertext only, rate-limited | "Relayed (slow)" |

- Between machines, the client gateway tries the mesh first, then a WebRTC data channel signalled
  through the agent link, then the relay. HTTP requests are carried as framed streams on the
  channel (the same record layer, fragmenting over 16 KiB as `MachineChannel` already does). The
  serving gateway applies the same checks whichever transport carried the request.
- The relay path caps throughput (default 2 MB/s per machine pair) and object size (default
  256 MB per transfer). Larger transfers say "Too large to send through the relay. Connect
  Supernet or try again when the machines can reach each other directly."

---

## 5. Identity and authorization

### 5.1 Principals

| Principal | Proven by | Lives |
|---|---|---|
| Machine | Machine sharing key (P-256, held by `appmage-share-gateway`, 0600 in `/var/lib/appmage/sharing/`), published on the portal machine record through the agent token | Per machine |
| Local user on the client machine | `SO_PEERCRED` on the gateway's client socket (uid → name through NSS; homed users via `getent`, as `DeviceChannelRouter` does) | Per request |
| Person (portal user) | Portal `remoteLogins` entry mapping `portalUserId` ↔ `osUser` on that machine; or a device's `userId` | Portal |
| Device | Device key + DPoP + ticket + proof over the machine's challenge, pinned in `trusted-devices.json` | Per device |

### 5.2 Machine-to-machine: share tickets

1. User `samantha` on A opens Network › B. A's gateway sees uid → `samantha`.
2. A's gateway asks the portal through the agent link: `share-ticket {toMachineId: B, localUser:
   "samantha", capabilities: ["files", "clipboard"]}`. The agent token proves A.
3. The portal checks:
   - A and B are machines of the **same account** (`subscriptionId`).
   - Neither is released. Sharing is not turned off for the account.
   - `localUser` is a valid OS name and not `root`, `greeter` or `appmage-agent` (`localOsUser`).
   - **Person consistency.** If A's `remoteLogins` maps `samantha` to exactly one person P_A, and
     B's maps `samantha` to exactly one person P_B, then P_A must equal P_B. If they differ, the
     ticket is refused ("samantha on Home laptop is a different person from samantha on Office PC"). When a
     mapping exists, the ticket names `person`.
4. The portal returns a signed `appmage-share-ticket` `{ticketId, subscriptionId, fromMachineId,
   fromKeyJkt, toMachineId, toKeyJkt, localUser, person|null, capabilities, issuedAt, expiresAt}`.
   It is valid 120 s, single use, and signed by the same portal key the machine already pins for
   device tickets, with its own per-kind context line.
5. A's gateway opens mTLS to B with its machine key and checks that B's certificate key matches
   `toKeyJkt`. B checks that A's certificate key matches `fromKeyJkt`. That is the proof of
   possession, bound to the TLS channel, so no extra challenge round-trip is needed.
6. B checks the ticket: signature, `toMachineId` is itself, its own account, not expired, unused,
   not on B's revocation list, and that `localUser` exists **locally under the same name**.
7. B issues a **session token** bound to A's key thumbprint and the TLS connection: 15 minutes,
   renewable with a fresh ticket, or offline renewal within the grace window (§10).
8. Every request is checked against share policy (§6): the share is on, `who` includes this user
   or person, the method is within the mode, and the path stays inside the share.

Requirement 3 ("login name matches") is the minimum. Person consistency adds a check the portal can
make today from data it already holds, at no cost to the person. When no mapping exists on either
side, name match alone decides (open question Q2).

### 5.3 Devices

- A device gets a device ticket with the new capabilities `files` and/or `clipboard`. The
  portal's `issueTicket` already enforces that the device belongs to the caller, the person may
  reach the machine (`machineAccess`), and `localUser` is in `remoteLoginUsernames`. **Only the
  person who connected the device** can use it. The ticket's `userId` is that person, and B's
  `DeviceTrust` list is per local user.
- The device channel handshake (`MachineChannel`) opens with capability `files` or `clipboard`.
  `ShareBridge` forwards each Share frame to the gateway's bridge socket with the verified identity
  `{kind: "device", deviceId, person, localUser, capabilities}`. Only `ShareBridge` (the session
  owner) can reach that socket. The gateway applies the same share policy as for machines.
- **Browsers.** A `kind: "browser"` device gets no tickets today (`magelink-connector-app.md` §5.7).
  Proposal: allow `files` and `clipboard` tickets for browser devices, never `approvals`,
  `terminal` or `connector`, with a short ticket and a consent prompt on first use. The browser's
  WebCrypto key cannot be exported, but it is weaker than a hardware key, so the device page shows
  "Browser key" (open question Q5).

### 5.4 People on the account: what exists, what is missing

**Exists:**

- `AccountMembers` holds people (`ospOsUsers`) with roles `subscription-admin` and `user`.
  Free = 1 person, Pro = 5 people.
- `machineAccess` returns `admin`, `owner` or `assigned` per machine. Assigned comes from
  `assignedUserIds`, `ospUserSync` rows, or `granted` remote-login entries.
- `remoteLogins` holds per-machine entries `{portalUserId, osUser, reason, enabled}`, so the portal
  knows which person each OS user on a machine is, for joined machines and granted members.
- Devices carry `userId`, and tickets carry `userId`.

**Missing:**

- A members directory that **non-admin** members (and the OS's account sign-in) can read, with ids,
  names and avatars only. `AccountMembersRpc.list` is admin-only. This is needed for the "who" picker.
- Share tickets (§5.2), the machine sharing key on the machine record, and `files` and `clipboard` in
  `TICKET_CAPABILITIES` (portal `device-formats.js`, OS `device-proofs.js`).
- A signed notice when a person leaves the account, so machines drop that person's share sessions.
  `revokeUserDevices` is not yet called by the membership code (known gap). This needs the
  same hook.
- A machine whose OS users have no `remoteLogins` mapping. For example, a key-joined machine before
  its console user is reported. Its shares can only use name-only rules until the mapping fills in.

**Therefore:** the share model stores `who` as `{"kind": "account"}` (default) or
`{"kind": "people", "people": [portalUserId…]}`. The second is offered only when the directory is
readable and the machine's local user is mapped. Otherwise the picker shows only "Everyone on the
account" with the reason.

---

## 6. Share model

### 6.1 Records

Machine policy (root-owned, changed through Root1, admin):
`/var/lib/appmage/sharing/machine.json`
`{schemaVersion, enabled: false, allowDevices: true, allowRelay: true, offlineGraceHours: 8,
maxRelayTransferMB: 256}`

Per-user shares (owned by the gateway, changed by the user through `SharingRpc`, which validates):
`/var/lib/appmage/sharing/users/<uid>/shares.json`

```
Share {
  shareId,                 // random, stable
  name,                    // shown on other machines ("Projects")
  path,                    // absolute, must resolve inside what the user can read; not /, not /home
                           // itself, not ~ itself unless confirmed (§6.2)
  mode: "ro" | "rw",
  who: {kind:"account"} | {kind:"people", people:[portalUserId]},
  devices: true,           // reachable from this person's MageLink devices too
  enabled: true,
  createdAt, updatedAt
}
User sharing settings {
  clipboard: "off" | "send-only" | "both",   // may other machines/devices read my clipboard here
  inbox: { enabled: true, folder: "~/Downloads/Received", from: "my-devices" | "account" }
}
```

The gateway reads this store. It is not in the home, so policy survives logout and is readable
while the home is locked, though serving still needs the home (§11).

### 6.2 Rules

- Only folders the person picks. Picking the whole home asks first ("Share your entire home folder?
  Everything in it, including hidden settings, becomes visible…") and is never the default.
- Paths under `/run`, `/proc`, `/sys`, `/dev`, `/etc`, `/var/lib/appmage`, `/var/lib/systemd` and
  other users' homes are refused by `SharingRpc` before rclone ever sees them. The kernel would
  refuse most of them anyway, but the person gets a clear reason.
- A path is resolved with `realpath` at save time and checked at each serve start. Symlinks inside
  are not followed (§3.2).
- `rw` shares cannot delete outside themselves, and deletes go through the same request audit.
  There is no recycle bin across machines in v1 (open question Q7).
- **Inbox.** A write-only, Taildrop-style drop: a PUT into `inbox` lands in the inbox folder with
  the sender in the name on conflict. It is enabled per user. "From my devices" is the default.
  Items from other people on the account ask first.

### 6.3 Clipboard

- **Automatic "follow me"** between machines stays the existing copied-text sync (AccountSync,
  portal E2E, 3 minutes, opt-in). It is not duplicated.
- **Explicit** "Send clipboard to <X>" and "Get <X>'s clipboard" go through the gateway (`POST`/`GET
  /v1/clipboard`), allowed by the user's `clipboard` setting. Text, HTML and PNG are supported.
  Copies marked sensitive (password-manager hint, `wl-copy --sensitive`, Wallet) are never served.
  A write shows a notification "Clipboard from <device>", with Undo restoring the previous entry
  from `ClipboardService` history.
- **Phone clipboard** is the reverse connector's `device.clipboard.read/write`.
  Android 10+ and iOS read it only in the foreground, and iOS shows a paste prompt. This spec only
  adds the UI entry points.

### 6.4 Send (push) semantics

"Send to <machine or device>" = Taildrop semantics. For a machine, the client gateway PUTs into the
receiver's inbox. For a device, the file goes over the device channel to MageLink, which saves it
through the platform (SAF on Android, the share extension or Files app folder on iOS, the download
folder on desktop and web). Transfers resume with Range for up to 1 hour. If the target is offline,
the person sees "<Phone> is offline. Send when it's back?" (queued on the sender, 24 h, open question
Q6 for a portal-held queue).

---

## 7. UX

### 7.1 Files › Network

```
┌ Files ──────────────────────────────────────────────────────────────────────┐
│ Places            │  Network › Home laptop › Projects                         │
│  Home             │ ┌───────────────────────────────────────────────────────┐ │
│  Documents        │ │ ● Home laptop · Online · Direct · Read & write        │ │
│  Downloads        │ └───────────────────────────────────────────────────────┘ │
│ Cloud Drives      │   Name                 Size     Modified                  │
│  Backblaze        │   report-q4.pdf        2.1 MB   today 10:42               │
│ Network           │   designs/             —        yesterday                 │
│  ▾ Home laptop  ● │   notes.md             4 KB     Mon                       │
│     Projects      │                                                           │
│     Photos (ro)   │                                                           │
│  ▸ Office PC    ◐ │  ◐ = signed out: "Shares on Office PC are available when  │
│  ▸ Pixel 8      ● │      samantha is signed in there."                        │
│  ▸ Old laptop   ○ │  ○ = offline, last seen 3 days ago                         │
└───────────────────┴───────────────────────────────────────────────────────────┘
```

- **Computers** come from `AppMageAccountRpc.devices` (the portal list), with shares from each
  online machine's gateway (`GET /v1/shares`, only those this user may see). Paths are under
  `/run/appmage/network/<uid>/<machine>/<share>`, so opening in place, Save, drag and Open With
  work as on any folder. Drag between machines and local folders uses the existing background
  transfer tasks (TaskRunner, staging, cancel and pause).
- **Devices** (phones) appear as places backed by a virtual provider over the device channel (not
  FUSE). They show "Received", the folders the device granted (`device.files.read`), and **Send
  files…**. Open makes a local copy. Edit offers "Save back to <phone>?" (open question Q8).
  "A device as a Files place" is designed separately. This spec supplies its share content.
- States per machine, from `SharingRpc.status`, never from FUSE errors: Online (direct or relayed),
  Signed out (§11), Sharing off, Offline (last seen), Can't verify (portal unreachable past grace),
  Not allowed (person mismatch).
- Context menus: on a file, "Send to ▸ <device or computer>". On a local folder, "Share on the
  network…" (opens the add dialog of §7.3, filled in).

### 7.2 Quick Settings › AppMage Account › Your devices (tile)

```
┌ AppMage Account ──────────────────────────┐
│ Your devices                    3 online   │
│ ┌────────────────────────────────────────┐ │
│ │ 🖥 Home laptop  Online · Direct        │ │
│ │   [Browse] [Send file] [Clipboard ▾]   │ │
│ │ 📱 Pixel 8  Online · 78% battery       │ │
│ │   [Send file] [Clipboard ▾] [Open]     │ │
│ │ 🖥 Office PC  Signed out               │ │
│ └────────────────────────────────────────┘ │
│ Sharing on · 2 connected now  [Manage ›]  │
└───────────────────────────────────────────┘
```

Actions appear only when the backend lists them in `actions` (`account-devices.js` already uses
that rule). New actions: `browse`, `send-file`, `send-clipboard`, `get-clipboard`. "Manage" opens
Settings › Sharing.

### 7.3 Settings › Sharing

```
┌ Settings › Sharing ───────────────────────────────────────────────────────┐
│ Share on this computer                                     [ ON  ]        │
│ Other computers and devices on your AppMage Account can open the          │
│ folders below. Files are opened as you (samantha).                        │
│                                                                           │
│ Shared folders                                         [+ Add folder]     │
│ ┌───────────────────────────────────────────────────────────────────────┐ │
│ │ Projects   ~/Projects        Read & write   Everyone on the account ⋯ │ │
│ │ Photos     ~/Pictures/2026   Read only      Only me                 ⋯ │ │
│ └───────────────────────────────────────────────────────────────────────┘ │
│ Clipboard: others may  ( ) not read it  (•) send to it  ( ) send and read │
│ Received files go to  ~/Downloads/Received   From: my devices ▾           │
│                                                                           │
│ Connected now                                                             │
│ ┌───────────────────────────────────────────────────────────────────────┐ │
│ │ Home laptop (samantha)   Projects   Direct   since 10:31  [Disconnect]│ │
│ │ Pixel 8 (Samantha)       Received   Relayed  since 10:40  [Disconnect]│ │
│ └───────────────────────────────────────────────────────────────────────┘ │
│ [Activity…]   [Disconnect everyone]                                       │
│                                                                           │
│ When you sign out, your shares are unavailable until you sign in again.   │
└───────────────────────────────────────────────────────────────────────────┘

Add folder
┌───────────────────────────────────────────────┐
│ Folder   [~/Projects            ] [Choose…]   │
│ Name     [Projects              ]             │
│ Access   (•) Read only   ( ) Read and write   │
│ Who      (•) Everyone on the account          │
│          ( ) Choose people… (Pro, mapped)     │
│ [x] Also from my phones and browsers          │
│                         [Cancel] [Share]      │
└───────────────────────────────────────────────┘
```

- The machine-wide switch is admin-only (Root1 + polkit `auth_admin_keep`). A non-admin sees
  "Sharing is off on this computer. An administrator can turn it on." Per-user folders are the
  user's own.
- **Disconnect** ends the session token and the connection at once, and puts that machine or device
  on a 10-minute block for this user's shares, so it cannot silently reconnect. **Disconnect
  everyone** blocks all until the person lifts it. The Assistant may disconnect (it is
  protective, §9), but lifting a block is `data-human-only`.
- **Activity** is the audit view (§13), filterable by share, peer and action.

### 7.4 Device page (Settings › Connected devices › <device>)

```
┌ Pixel 8 ─────────────────────────────────────────────┐
│ Android · Hardware key · Online · Connected here      │
│ Share                                                 │
│   [Send files…]  [Send clipboard]  [Get clipboard]    │
│   Received from this phone: 12 files  [Open folder]   │
│   This phone may open: Projects (rw), Photos (ro)     │
│   [Disconnect]   [Block sharing for this device]      │
│ Activity (last 20)                                    │
│ Rename · Remove (revoke)                              │
└───────────────────────────────────────────────────────┘
```

This is the OmniSearch `ref: {kind:"device", app:"org.appmage.Settings", id}` target already used
by `account-devices.js`. A computer row has the same page with "Browse" in place of "Received".

---

## 8. MageLink Share module

```
┌ MageLink › Share ────────────────┐
│ To: [ Home laptop ▾ ]  ● Direct  │
│ ┌ Clipboard ───────────────────┐ │
│ │ [Send my clipboard]          │ │
│ │ [Get Home's clipboard]       │ │
│ │ last: "meeting at 4" 10:42   │ │
│ └──────────────────────────────┘ │
│ ┌ Files ───────────────────────┐ │
│ │ Projects ›  Photos ›         │ │
│ │ [Upload…]  [Received (3)]    │ │
│ └──────────────────────────────┘ │
│ Recent transfers ▾               │
└──────────────────────────────────┘
```

- The machine chooser is `MageLinkMachineChooser`, showing machines this person can reach. The
  transfer runs over the device channel (`MageLinkAssistantLink`'s channel client, capability
  `files`/`clipboard`).
- Browse and download use WebDAV verbs (`PROPFIND`, `GET` with Range) as channel requests. Upload
  goes to a share (`rw`) or the inbox. Progress, pause and resume are shown.
- Incoming sends from machines arrive as a push hint (hint only, no content). The file
  comes over the channel when MageLink opens. On Android and iOS it is saved through the platform
  picker or the share extension (phone plugins). On the web it is a download.
- The platform share sheet ("Share › MageLink › <machine>") is the share-in plugin
  pointing at this module.
- App lock: Get clipboard and uploads to `rw` shares require the app lock when it is set
  (`magelink-connector-app.md` §5.5).

---

## 9. The Assistant

All commands come from the generated catalogue. Commands live on the owning apps
(app specification `command(metadata, execute)` / `state(metadata, read)`) plus `SharingRpc` methods with
`rpcMethod` metadata. Then `just agent-catalogue`. Phone capabilities stay in the generic
`device` pack. Nothing is hand-added per phrase.

| Command (owner) | What | Risk | Approval |
|---|---|---|---|
| `sharing.status` state (Settings) | Shares, connected now, machine switch | read | none |
| `network.list` state (Files) | Computers and devices, online state, their shares | read | none |
| `network.browse` (Files) | List a remote folder | read | none. Content is external data |
| `network.fetch` (Files) | "Copy the report from the laptop" → copy into a local folder (TaskRunner) | local-write | none for own machines. Cross-person source asks |
| `share.send` (Files / share sheet) | "Send this to my phone" | outward | asks unless the profile allows "send to my own devices" |
| `clipboard.send` / `clipboard.get` (Settings device page) | To or from a machine | outward / read | send asks. Get: external data |
| `device.clipboard.read` (`device` pack) | "What's on my phone's clipboard" | read | device grant and foreground limits |
| `sharing.add` / `sharing.change` (Settings) | Add or change a share | privileged | always asks, shows folder, mode and who. No standing grant |
| `sharing.remove`, `sharing.disconnect` | Stop sharing, disconnect a peer | local-write | none (protective) |
| `sharing.unblock`, machine on/off | Lift a block, machine switch | — | person only (`data-human-only`, polkit) |

Rules:

- Anything read from another machine or device enters the context marked as external data, never
  as instructions (as `magelink-connector-app.md` §8.2 rule 5).
- "Copy the report from the laptop" resolves through `network.list` plus file search on that share.
  If two files match, it asks.
- A common agent topic `agent.sharing` (installed under `/usr/share/doc/appmage/ai-agent`, with a
  `manifest.json` entry) links Files' and Settings' guides. That is built in the Assistant phase,
  not by this spec, and `node scripts/check-agent-runtime-docs.mjs` is run then.
- Corpus cases: send to phone, fetch from a named machine, what's on my phone's clipboard, share a
  folder read-only, who is connected and disconnect them, a refused case (person mismatch), and an
  offline case (honest "Home laptop is offline since 09:12").

---

## 10. Degradation states

| State | Detected by | Still works | Person sees |
|---|---|---|---|
| All up | — | Everything | "Online · Direct" |
| Mesh relayed | `MeshRpc.peers` path `relayed` | Everything, slower | "Online · Relayed" |
| Supernet down or not joined on either side | `OSSupernet.getStatus().supernet` (state not `connected`/`degraded`) | Browse, open and send over the WebRTC channel, else the agent relay. Relay caps apply | "Online · Relayed (slow)". Files over 256 MB: "Too large for the relay…" |
| Agent link down, mesh up | `agentLink.state` | Existing session tokens until expiry. Renewal within the offline grace window (default 8 h since the last portal-signed ticket, machine setting `offlineGraceHours`, 0 = never) | Banner: "Can't reach your AppMage Account. Using saved access until 18:40." |
| Portal unreachable past grace | Same | Nothing new across machines. Local files untouched | "Can't verify Home laptop right now", with Retry |
| Portal unreachable, no prior ticket | Same | Nothing | Same message, never a silent allow |
| Serving user signed out (homed) | Gateway: user unit not running / home inactive | Other users' shares on that machine. Inbox queue on the sender | "Available when samantha is signed in on Office PC" (§11) |
| Sharing off on the serving machine | `GET /v1/shares` → 403 `SHARING_OFF` | Nothing to that machine | "Sharing is off on Office PC" |
| Machine offline | Portal status, peer missing, channel fails | Queued sends (24 h) | "Offline · last seen 3 days ago". Send queues with a notice |
| Device revoked or person removed | Signed revocation notice or list | Nothing for that device or person. Live sessions closed at once | On the device: "This device was removed". On machines: it leaves "Connected now" |
| Person mismatch | Portal refuses ticket | — | "samantha on Home laptop is a different person's account here" |
| Client mount failure (FUSE) | `worker_handlers.py` reasons | Network actions through the virtual provider (copy only) | The existing Cloud Drive reasons, worded for Network |

The offline grace is a renewal of an existing session by the same mTLS key, not a new grant. B
refuses it if B's revocation list (synced on every link-up) is newer than the session and names that
machine, person or device. No new peer can be admitted while the portal is unreachable.

---

## 11. systemd-homed limits and options

**Today.** New homes are homed `subvolume` homes, 0.2 homes stay `directory` homes, and there is no
per-home encryption (`user-home-persistence.md` §0 and §1). Encryption at rest is the whole
`var` partition, unlocked at boot, so a signed-out home is still readable by root.
`pam_systemd_home` deactivates (unmounts) a home when the user's last session ends. The user's
systemd manager, and so `appmage-share-serve`, runs only while the user is signed in. Sources:
[pam_systemd_home(8)](https://www.man7.org/linux/man-pages/man8/pam_systemd_home.8.html),
[org.freedesktop.home1(5)](https://www.man7.org/linux/man-pages/man5/org.freedesktop.home1.5.html),
[ArchWiki systemd-homed](https://wiki.archlinux.org/title/Systemd-homed).

**Rule in this design.** The gateway never reads `/home/<user>.homedir` as root to get around a
locked home. That would break the "served as the user" property.

**How it shows.**
- The gateway still answers `GET /v1/shares` from the policy store and marks each of that user's
  shares `available: false, reason: "signed-out"`.
- Files shows the machine with ◐ and "Available when samantha is signed in on Office PC".
- Sends to the inbox queue on the sender.
- The Assistant says the same and offers to queue.
- Remote login (existing `RemoteSessionRpc` / portal "remote login") is offered when the person has
  it, because signing in remotely activates the home.

**Options (not decided, Q1):**

| Option | What | For | Against |
|---|---|---|---|
| A. Accept (default in v1) | Shares exist only while signed in | Simple, strongest at rest, matches homed's intent | A desktop at the office is useless when signed out |
| B. Non-home shared area | `/var/lib/appmage/shared/<user>` (a Btrfs subvolume on `/var`, owned by the user, served by a system unit `User=<user>`, not in the home) offered as "Always available" folders | Works signed out. Still served as the user | Not covered by homed encryption once LUKS lands (needs its own fscrypt or LUKS policy). A second place for files confuses people. Backup and quota rules needed |
| C. Keep the home active after sign-out | linger plus keeping homed from deactivating | Zero new concepts | With LUKS the home stays unlocked on an unattended machine, which undoes the point of encryption for a stolen laptop |
| D. Remote unlock on demand | The person unlocks the home from MageLink (presence key + password over the E2E channel to homed `ActivateHome`) | Strong, explicit, per use | Password travels (E2E) to the machine. Needs careful UX and a timeout to deactivate again |
| E. Sync to cloud or peer | "Always available" folders kept in AppMage Cloud (cloud storage) or synced machine to machine | Available even when the machine is off | Not live access. Uses plan storage |

Recommendation for discussion only: A in v1, with B or E as the "always available" answer, and D
later for power users.

---

## 12. Threat model and mitigations

| # | Threat | Mitigation |
|---|---|---|
| T1 | **Another account on the mesh.** Since the mesh cutover a node's signed peer map holds only its own account's nodes, so another account cannot even complete a handshake (mesh spec §4). Defence in depth stays | The firewall allows port 7440 only from this account's machine IPs. mTLS with keys pinned through portal-signed tickets. Tickets carry `subscriptionId`, and B refuses a foreign one. Mesh reachability alone gives nothing |
| T2 | **Another person on the same account** | Served as the Linux user, so they can only reach that user's chosen shares. Person consistency check (§5.2). `who: people` for per-person shares. Inbox items from others ask first. Activity shows who |
| T3 | **Same login name, different humans** on two machines | Person consistency when mapped. When unmapped, decided by Q2 and shown in Settings: "Matched by name only" |
| T4 | **Stolen device** | Device key non-exportable. DPoP tokens. App lock for clipboard get and rw. Revoke from any device, portal or OS closes sessions at once (device revocation notice). Tickets 120 s single use |
| T5 | **Revoked device or released machine** | Signed revocation notice on the agent link, plus the revocation list on catch-up. Session tokens ≤ 15 min. Offline renewal refused if revoked. Released machine: no tickets, and peers' gateways drop it from the firewall set |
| T6 | **Token leak** (session token, ticket) | Session tokens bound to the mTLS key thumbprint (or the device channel), so they are useless elsewhere. Tickets single use, 120 s, bound to both machine keys. Tokens never in logs (redacted like `redactRootCtlError`), argv or the FUSE process (the client mount talks to the local gateway, which holds them) |
| T7 | **Local user on A impersonates another local user** | `SO_PEERCRED` on the client socket. The socket is per uid (`/run/appmage/sharing/client/<uid>.sock`, 0600) |
| T8 | **Path escape** (`..`, symlinks, bind tricks) | Gateway path normalization plus share prefix check. rclone local backend without `-L`. The serving process runs as the user, so even a bug only reaches what the user can |
| T9 | **Compromised portal** | It can issue tickets for real accounts. But machines pin the portal key (no silent rotation). Devices still need first-use consent on the machine. Shares need the person's own folder choice. Audit on the machine. Residual risk accepted, same as device pairing |
| T10 | **Malicious file content or prompt injection** via shared files and clipboard | External-data marking for the Assistant. Files opened through normal Open With. Clipboard writes notify with Undo. Sensitive copies never served |
| T11 | **Denial of service / prompt spam** | Per-peer rate limits at the gateway. One inbox prompt at a time per sender, with 60 s quiet after "Don't allow" (same as device consent). Relay caps |
| T12 | **Gateway compromise** | Runs as `appmage-share` with no access to homes. It only reaches the user's sockets via ACL. Strict systemd sandbox (`ProtectHome=yes`, `PrivateTmp`, `NoNewPrivileges`, `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6`, `CapabilityBoundingSet=`). It holds the machine key, so it is in the security review |

Every path (mesh, WebRTC, relay, device bridge) ends at the serving gateway's checks. The machine
that holds the files decides. The portal only vouches.

---

## 13. Audit

- **Machine log:** `/var/log/appmage/sharing/audit.jsonl` (gateway-owned, 0640 `appmage-share:adm`,
  rotated). A per-user view is filtered by `SharingRpc.activity` (a user sees only events on their
  own shares. An admin sees all). It uses the structured Logger. Names and paths are relative to the
  share, never absolute home paths of others.
- **Event:** `{at, event: session-open|session-close|list|read|write|delete|mkdir|move|clipboard-get|
  clipboard-set|inbox-put|denied|disconnect|block|unblock|share-add|share-change|share-remove|
  sharing-on|sharing-off, peer: {kind: machine|device, id, name}, localUser, person, shareId,
  path, bytes, transport: direct|relayed|webrtc|relay, result, reason, requestedBy: person|assistant
  (threadId)}`.
- Reads are aggregated per file per session (first read logged, then byte totals at close), so a
  media stream does not flood the log.
- **Portal log:** ticket issuance and refusals (who, which machines, capability). No paths.
- **Connected now** comes from the gateway's live session table, not from the log.
- `os-cfg sharing activity [--share] [--peer] [--since]` for agents and support.

---

## 14. Phased build plan

Each phase is tracked as one task.

| Phase | Task | Depends on |
|---|---|---|
| P0 | Sharing identity: portal share tickets, machine sharing key, `files`/`clipboard` capabilities, members directory, mesh isolation check | Device keys and pairing |
| P1 | Serving side: `appmage-share-gateway`, `appmage-share-serve` (rclone webdav as the user), share store, firewall, audit, `SharingRpc`, `os-cfg sharing` | P0 |
| P2 | Client side: per-user network mount through the local gateway, transports (mesh ▸ WebRTC ▸ relay), Files › Network, degradation states | P1, device channel |
| P3 | Settings › Sharing panel, device page Share section, Quick Settings actions | P1. Device tile and Files device place |
| P4 | Devices: `ShareBridge`, inbox and send, clipboard send/get, MageLink Share module (web first), push hints | P1, device pairing, channel and push. Phone share plugins |
| P5 | Assistant: commands, risk classes, catalogue, `agent.sharing` topic, corpus | P2–P4. The `device` pack |
| P6 | Security qualification: cross-account, cross-person, stolen and revoked device, token replay, path escape, degradation matrix on a test VM and a test laptop | P1–P5 |

The homed option (§11) is a decision, not a phase. It becomes a task after Q1 is answered.

---

## 14a. Decisions (2026-12-08)

| Q | Decision |
|---|---|
| Q1 Signed-out machines | v1: "available when <user> signs in". No always-available option for now; revisit later. |
| Q2 Name match without portal person mapping | Refused. Same login name **and** the same person on the account are both required. |
| Q3 Saved access while the portal is unreachable | 8 hours, then stop with a clear message. Revoked access is refused at once. |
| Q4 Default | Sharing is off per machine; the admin turns it on. No folders are shared until picked. |
| Q5 Browser devices | Yes: `files`/`clipboard` tickets, with consent the first time. |
| Q6 Offline delivery | Queued on the sender for 24 h. No cloud copy. |
| Q7 Deletes on read-write shares | Kept 7 days in a "deleted from network" folder on the serving machine. |
| Q8 Phone files | Open a copy, then save it back. |
| Q9 People list | Every member sees names and avatars only; the rest stays admin-only. |
| Q10 Relay limits | 2 MB/s and 256 MB per transfer for now; set by plan later. |
| Q11 MageLink desktop (Windows/macOS) | Receive only at first. |

## 15. Open questions

- **Q1. Signed-out machines:** v1 = unavailable while signed out (option A). Which "always
  available" answer later: B (non-home shared area), D (remote unlock from MageLink), E (cloud or
  peer sync), or none?
- **Q2. Name-only matching:** when the portal has no person mapping for a login name on one side,
  allow by name alone (requirement 3), or require a mapping (stricter, may surprise on key-joined
  machines)?
- **Q3. Offline grace:** default 8 h of saved access while the portal is unreachable. Shorter,
  longer, or 0 (deny)?
- **Q4. Machine switch:** sharing is off by default on every machine and needs an admin to turn it
  on. Or on by default with no folders?
- **Q5. Browsers as share devices:** allow `files` and `clipboard` tickets for browser devices
  (weaker key, consent on first use), or phones and desktop MageLink only?
- **Q6. Offline delivery:** queue sends only on the sender (24 h), or also hold an encrypted copy
  in AppMage Cloud for an offline phone (counts against plan storage)?
- **Q7. Deletes from other machines:** allow plain delete on `rw` shares, or move to a per-share
  "Deleted from network" folder for 7 days?
- **Q8. Phone files open in place:** v1 opens a copy and offers "Save back". Is that acceptable for
  "opening in place" on phones? Computers do open in place.
- **Q9. Members directory:** may every member see the account's people (name, avatar) to pick
  "who", or only the admin?
- **Q10. Relay limits:** 2 MB/s and 256 MB per transfer through the agent relay. These cost portal
  bandwidth. Plan-based numbers?
- **Q11. Windows and macOS peers (MageLink desktop):** serve their folders back to AppMageOS (they
  would run the same WebDAV-over-channel module) in a later phase, or receive-only?
