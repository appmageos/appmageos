---
title: AppMage Mesh Network (Supernet without NetBird)
description: Specification for an AppMage-owned WireGuard mesh under the Supernet name. Covers isolation by construction per account, the control plane on the portal and machine-agent channel, kernel WireGuard data plane, NAT traversal, one edge service (relay, STUN/TURN, public-link ingress), remote desktop over the mesh, DNS, OS integration, performance and security targets, layered access control, horizontally scaled servers on NATS, public links (funnel), an extension model for built-in features, a plain cutover from NetBird, phases, and open questions.
guide: architecture
version: 0.2.1
last_updated: 2026-12-19
maturity: concept
---

# AppMage Mesh Network (Supernet without NetBird)

Status: **proposal for review**. No code exists yet. This document is the
source of truth for the expected behaviour; phases are listed in §15.

## 1. Decision and goals

The decision (2026-12-12): full mesh networking between a person's
machines matters a lot. That means real IP reach between all machines of one
AppMage Account: SSH, file shares, any port, and Machines VMs across computers.
Each account must be sealed off from every other account. NetBird's free
self-hosted edition can't do that (§2.1). We will build our own mesh under the
**AppMage Supernet** name and retire NetBird.

The standing requirements for this mesh (all 2026-12-12):

1. **No performance compromise.** Numeric targets and how we measure them are
   in §10.
2. **No security compromise.** Nothing may be weaker than NetBird is today. The
   security contract is in §11.
3. **A lot of useful features, built in and easy to extend.** Each feature is a
   separate extension (§12). Adding one must not touch the core.
4. **Layered access control.**
   - A precise low-level ACL is the enforcement layer. It is compiled to
     per-peer WireGuard allowed-IPs and per-port nftables rules on every node.
   - Easy groups, tags, roles and allow/block lists sit on top and compile
     down to it.
   - The policy is versioned, signed and applied atomically.
   - You can ask "can A reach B on port X?" and get an explanation.
   - It must work without hiccups at all times: nodes keep their last-known-good
     policy when the control plane is unreachable.

   See §4.4 and §13.
5. **Public links ("funnel").** A person publishes a local service or folder on
   any of their devices at a public HTTPS URL, with per-link controls and abuse
   handling. See §14.
6. **Horizontally scaled server side.** The coordinator, policy distribution,
   relays and the link edge run as stateless replicas on the existing NATS
   model of `OSPortalAgentManager`, with no single point of failure. See §13.
7. **No backward compatibility.** There are no real AppMageOS users yet. There
   is no side-by-side migration: we design the clean target, re-enrol our own
   dev machines and retire NetBird in one cutover (§15, Phase 4).

Goals:

- **G1. Isolation by construction.** A machine never receives the public key or
  endpoint of a machine in another account unless an explicit, accepted,
  time-limited share says so. WireGuard then makes cross-account traffic
  cryptographically impossible. No filter rule is needed for that, though one
  still exists as a second layer.
- **G2. No setup keys.** A machine joins the mesh because it joined the account
  (sign-in or joining key, see [AppMage Account sign-in](appmage-account-sign-in.md)).
  Its private key is created on the machine and never leaves it.
- **G3. Kernel WireGuard fast path.** Direct traffic runs in the kernel with
  no userspace copy.
- **G4. Works anywhere.** Direct paths come from hole punching, with a relay
  fallback that works on networks that only allow HTTPS.
- **G5. Keeps working when the portal is down.** Existing tunnels keep running.
  New connections degrade in a stated way (§13.4).
- **G6. One definition for agents.** Every mesh command is one `CliGroup` spec,
  used by both os-cfg and the Assistant's `os` tool (AGENTS.md).
- **G7. Trial machines can never join** (§9).

Non-goals for this spec: a mobile, Windows or macOS client. The design keeps
the door open for them (§3.4, Q6).

## How Supernet works, step by step

1. You sign in to your AppMage Account on a computer and leave **Join this
   computer** ticked. That's the only step. There are no codes or keys to copy.
2. The computer makes its own secret key. The key never leaves the computer;
   only its public half is sent to AppMage.
3. AppMage gives the computer a private address and a name, such as
   `laptop.alex`.
4. AppMage sends each of your computers a signed list of your *other*
   computers. Nobody outside your account is ever on that list, so their
   computers can't even start a connection to yours.
5. Two of your computers try to reach each other directly, even through home
   routers. Most of the time this works, and traffic goes straight between
   them, encrypted.
6. If a network blocks that (some offices, hotels, phone hotspots), the
   traffic goes through an AppMage relay instead. It is still encrypted end to
   end; the relay only passes sealed packets along. When a direct path opens
   up later, they switch to it by themselves.
7. Now you can use SSH, share files, open a remote desktop or reach a VM
   between your computers, as if they were on one home network.
8. Who may reach what comes from simple rules: "my devices", "family",
   "team", or "allow Anna to use this computer's files". AppMage turns them
   into exact per-computer rules, signs them, and every computer switches to
   the new rules in one step.
9. You can ask "can my laptop reach the NAS on file sharing?" and get yes or
   no, with the reason.
10. If a laptop is lost, you remove it in the portal or in Settings. Within
    about ten seconds, your other computers forget its key and it can't reach
    them any more.
11. If AppMage itself goes down, your computers keep the last rules and list
    they had. Existing connections keep working, and so do roaming and relays.
    Only new computers and rule changes wait until it's back.
12. Optionally, you can publish one folder or app on a public web link for an
    hour. It has its own password or sign-in, and you can stop it at any time.

## 2. Where we are today

### 2.1 NetBird licences and the isolation gap (researched 2026-12-12)

- **Licence split.** Since v0.53.0 (announced 4 August 2025), NetBird's
  `management/`, `signal/` and `relay/` directories and its dashboard are
  **AGPLv3**. The repository root and all client applications stay
  **BSD-3-Clause**. Releases before v0.53.0 keep BSD-3. A commercial
  non-AGPL licence is offered. [S1]
- **Self-hosted means one account.** NetBird's own documentation says a
  self-hosted deployment, open source or commercial, is a single account.
  Groups, policies and networks inside it are "segmentation, not isolated
  tenants". The commercial licence does **not** add multi-tenancy. Their MSP
  portal is Cloud-only and not available self-hosted. For several customers,
  NetBird's advice is a separate licensed stack per customer. [S2][S3]
- **The point, stated precisely.** It is slightly stronger than "needs
  the enterprise plan". No self-hosted NetBird edition gives tenant isolation.
  Only NetBird Cloud's MSP portal, or one stack per tenant, does. We can't
  run one stack per account at 10k installs.

### 2.2 How the NetBird-based Supernet isolated accounts

- Every AppMage subscription lived in **one NetBird account** with one service
  user, one API token with reach over every tenant, one 100.64.0.0/10 range and
  one built-in `All` group.
- Each subscription got its own device and admin groups plus one
  devices-to-devices policy. Setup keys carried `auto_groups`.
- So isolation depended entirely on every policy being correct within a shared
  admin plane. One extra policy that touches `All` would make every tenant
  reachable by every other. So would a policy edited by hand in the NetBird
  dashboard, or a route with a wrong distribution group. The same applies to
  account-wide settings (DNS, nameservers, posture checks, login expiry), which
  are shared.
- NetBird does give each peer only the peers its policies connect it to. So the
  *mechanism* we want already exists inside NetBird. What's missing is a tenant
  boundary that a configuration mistake can't cross.

### 2.3 What we already have and will reuse

| Piece | Where | Reused for |
|---|---|---|
| Account model: one plan, people, machines, one account per machine | [appmage-account-sign-in](appmage-account-sign-in.md) | Tenant = AppMage Account (subscription). Membership and machine ownership drive ACL defaults. |
| Join by sign-in (OAuth 2.1 + PKCE, device grant) and joining keys | same; `OSSupernet.attachWithEnrollment` | Mesh enrolment rides the existing join. No new enrolment UI. |
| Machine-agent outbound WSS (`appmage-machine-agent.service`, user `appmage-agent`, runs with nobody logged in) | [agent-connection-protocol](../design/subsystems/core/supernet/agent-connection-protocol.md), `apps/machine-agent/main.js` | Control channel for mesh frames (§5.2). Cloudflare carries WebSockets, so no new portal port is needed. |
| `remoteLogins` (who may log in as which OS user, and why) | account spec | Default ACLs and SSH principals (§12.4). |
| Root1 + polkit + session-agent chain | [privilege-elevation-and-root-execution](privilege-elevation-and-root-execution.md) | Every admin action on the mesh. |
| One `inet appmage` nftables table, replaced atomically | [firewall-and-supernet-routing-policy](firewall-and-supernet-routing-policy.md) | Mesh zone, inbound ACL sets, exit and subnet routing. |
| Portal URL from `resolve_portal_url()` only | [osportal-url-resolution](osportal-url-resolution.md) | The mesh daemon never resolves the portal itself (§7.1). |
| coturn with one-hour HMAC TURN REST credentials | remote-desktop-architecture §TURN | Replaced by the TURN module of `appmage-edge` for every consumer, with no coturn fallback (§6.6, Q19). Remote desktop inside an account moves onto the mesh (§6.7). |
| Endpoint security quarantine | [endpoint-security-and-quarantine](endpoint-security-and-quarantine.md) | Device posture hook (§11.6). |
| Heartbeat `supernet` status object, Settings and Quick Settings rendering | `OSSupernet._netbirdStatus` | Replaced by the meshd status object (§7.6). |

### 2.4 Corrections to existing docs

- `supernet/index.md` says the Tailscale client is proprietary. Tailscale's
  Linux client and DERP server are BSD-3 open source. Only some platform GUIs
  are closed.
- The same table lists NetBird as "BSD-3-Clause licence: Yes". Since v0.53
  that is true only for the client (§2.1).
- `netbird-integration.md` and `remote-access-and-network.md` describe per-
  subscription groups as tenant isolation. They should point to §2.2 here.

## 3. Building blocks and build-versus-adopt

### 3.1 Survey (2025/2026 state)

| Option | Licence | Isolation model | What we'd own | Maturity | Fit with our image |
|---|---|---|---|---|---|
| **Kernel WireGuard** + netlink | GPLv2 in-kernel; we only talk to it through generic netlink | Cryptokey routing: a peer not in the table can't complete a handshake | Configuration only | Mainline since Linux 5.6, audited protocol | Already in our kernel; no extra package |
| `wgctrl-go` | MIT [S9] | n/a (configuration library) | n/a | Stable | Go. Our daemons are Rust, so we'd use a Rust netlink crate instead |
| **wireguard-go** | MIT | n/a | n/a | Very mature. With GSO/GRO it has matched or passed kernel throughput on some hardware [S10] | A Go binary; useful only if a userspace data plane is ever needed |
| **boringtun** (Cloudflare) | BSD-3 | n/a | n/a | Runs on millions of mobile devices. Upstream activity is low; Firezone and Defguard ship forks [S6][S12] | Rust; the userspace fallback (§6.1) |
| NetBird ICE (pion/ice) + its own WS/QUIC relay + `sharedsock` (BPF-filtered raw socket sharing the WireGuard port with STUN) | Client BSD-3; relay AGPL | Single account (§2.1) | — | Production | We copy the *technique* (§6.2), not the code |
| **Tailscale** (DERP, disco, peer relays) | Client and `derper` BSD-3 | Tailnet per org (hosted control plane only) | — | Production. Over 90% of connections end up direct by their figures. Peer relays GA since Oct 2025 [S4][S5] | We copy the *design* (disco messages, home relay keyed by node key, peer relays) |
| **Headscale** | BSD-3 | Scoped to "a single Tailscale network … for personal use or a small open-source organisation". Users are not a hard tenant boundary [S7] | Would have to fork into multi-tenant | Mature for its scope | Tailscale client needed on every machine; one tailnet per server process |
| **Nebula** | MIT | Certificate CA per network; groups from cert metadata drive a built-in firewall [S8] | Lighthouse + PKI | Mature (Slack) | Own userspace TUN data plane, so no kernel WireGuard; one CA per tenant is possible, but its protocol is not WireGuard |
| **innernet** | MIT | One network per server; CIDR ACLs | — | Its README says no independent security audit and "experimental" [S8] | Kernel WG, but single-tenant |
| **Netmaker** | Apache-2.0 core (moved off SSPL in 2023) | Multi-tenancy only in EE/MSP licences; CE has one default tenant [S11] | — | Production | Same gap as NetBird |
| **Firezone** (connlib, relay, gateway in `rust/`) | Apache-2.0 for `rust/`; Elastic 2.0 for its Elixir portal [S12] | Their portal (not usable) | Could borrow crates | Production | Rust, boringtun fork, sans-IO ICE ("snownet"), relays as ICE candidates. Best reference for a Rust data plane |
| **str0m** / its extracted ICE crate (`is`) | MIT OR Apache-2.0 [S13] | n/a | n/a | Used in production WebRTC SFUs | Sans-IO ICE agent in Rust; plugs into our own event loop |
| webrtc-rs ICE | MIT/Apache | n/a | n/a | Larger, async, heavier | Second choice to str0m |

### 3.2 Recommendation: build the control plane and the daemon; adopt the primitives

**Build:**

- the mesh coordinator as a **module inside the existing `OSPortalAgentManager`**
  replicas (no new service);
- one small signer and token process (`appmage-signer`);
- one Rust edge service, `appmage-edge`: mesh relay, STUN/TURN and the
  public-link ingress in one binary (§6.3);
- one Rust daemon on the OS (`appmage-meshd`), which also carries the
  public-link connector as a privilege-dropped process (§7.1).

**Adopt** permissively licensed primitives:

- kernel WireGuard over generic netlink (`netlink-packet-wireguard`/`genetlink`, MIT);
- boringtun (BSD-3) only as the userspace fallback;
- str0m's ICE crate (MIT/Apache) *or* a disco-style prober of our own (decided in the Phase 0 spike, §15).

**Why not adopt a whole system:**

- Every complete open-source mesh puts tenancy either in a paid tier (NetBird,
  Netmaker) or nowhere (Headscale, innernet, Nebula's one-CA-per-network).
  Forking one into a multi-tenant product means owning a large Go codebase
  whose upstream doesn't share our goal.
- The tenant boundary is the one property we must own. It lives in the code
  that builds peer maps. That code is small (§4) and must sit in our portal
  next to the account model.
- The data plane is the kernel's, so we don't own crypto.
- What we write: map building and signing; enrolment over an existing channel;
  a prober; a relay that forwards opaque packets by key; DNS stub, nft sets and
  status. Firezone shows that a production-grade Rust version of the client
  and relay is a few tens of thousands of lines, not hundreds.

**Owned code budget (rough):**

| Part | Size |
|---|---|
| `appmage-meshd` | ~8–12k lines of Rust |
| `appmage-edge` (relay ~2–3k, TURN glue ~1–2k on a TURN crate, links ingress ~3–4k) | ~6–9k lines of Rust |
| coordinator module + `appmage-signer` + policy compiler | ~3–4k lines of JS |
| extensions | each small (§12) |

### 3.3 Language and packaging

- Rust, like `session-agent`, `shell` and `appmage-remote-sessiond`.
- Built in the pinned `appmage-shell-builder` container by `scripts/build-os.sh`
  (AGENTS.md §8). Never a prebuilt in `mkosi.extra`.
- The relay is built in the same container and deployed as a hosted
  service.

### 3.4 Future non-AppMageOS clients

A phone or desktop client would use boringtun (BSD-3, already proven on mobile)
with the same control protocol. Keeping the protocol transport-neutral (frames
over the agent WSS today) makes that possible without changing the portal (Q6).

## 4. Isolation by construction

### 4.1 Definitions

- **Tenant:** one AppMage Account (subscription id). A machine belongs to
  exactly one tenant: the account spec's "one account per machine".
- **Node:** one enrolled machine's mesh identity:
  `{nodeId, machineId, tenantId, nodeKey (X25519 WireGuard public key), discoKey (X25519), addresses, owner, tags}`.
- **Peer map** for node *n*: the signed list of node entries *n* may configure
  as WireGuard peers. It also carries the ACL, DNS records and service records
  that concern *n*.
- **Share grant:** an explicit cross-tenant record (§12.6), accepted by both
  sides, with `notAfter`.

### 4.2 The invariant

> **I1.** For every node *n* and every entry *e* in `map(n)`:
> `tenant(e) = tenant(n)`, **or** *e* is covered by a live share grant *g*
> that names *n*'s tenant (or *n*) and *e*'s machine or service. *g* must be
> accepted by both tenants' admins, and `now < g.notAfter`. In that case *e*
> carries `grantId = g.id` and the ports *g* allows.

### 4.3 Why I1 makes cross-tenant traffic impossible

1. A WireGuard interface accepts a transport packet only if it decrypts under a
   session key from a completed Noise_IK handshake [S14].
2. When a responder gets a handshake initiation, it decrypts the initiator's
   static public key and looks it up in its own peer table. An unknown key gets
   no response and creates no session.
3. Sending a valid initiation requires the initiator to know the responder's
   static public key.
4. Peers are configured only by `appmage-meshd`, and only from verified maps
   (§5.4). So a node in tenant B is absent from every tenant-A peer table, and
   tenant-A keys are absent from B's. No handshake can complete in either
   direction, so no packet is accepted.
5. Cryptokey routing also binds each peer to its `AllowedIPs`. A packet that
   decrypts under peer *p* but carries a source address outside `AllowedIPs(p)`
   is dropped. So a mesh source address always proves *which node* sent the
   packet. That is why per-node ACLs keyed on mesh addresses are sound (§12.2).
6. Endpoints (public IP:port) are also included only for map entries. A node
   never learns where a foreign node lives, and the relay refuses to forward
   between tenants (§6.3).

The only remaining way across is a bug or a compromise in the component that
**builds and signs** maps. That component is constrained three times:

- **(a) Built per tenant.** the coordinator module's `buildMap(nodeId)` queries nodes with
  `tenantId` taken from the authenticated machine token's `subscriptionId`
  claim, never from request data. Shares are added by a separate join over
  grant records.
- **(b) Checked again by a separate signer.** `appmage-signer` is a small process
  with the only copy of the map-signing key. It re-checks I1 against its own
  read of node→tenant and grant records before signing, and refuses otherwise.
  A compromised portal web process can't get a mixed map signed without also
  compromising the signer's data source. Signer isolation level: Q12.
- **(c) Checked again on the machine.** `appmage-meshd` checks that every entry
  without a `grantId` has `tenantId` equal to its own, and that every
  `grantId` entry has a grant record in the same signed map. Otherwise it
  rejects the whole map and keeps the last good one.

A property test (P1-AC9) generates random tenants, nodes and grants and asserts
I1 over the builder, the signer and meshd's verifier, each independently.

### 4.4 Layered access control inside a tenant

Between tenants the rule is fixed: deny, by I1. Inside a tenant, access is
policy. The policy has two layers. Only the lower layer is enforced. The upper
layer exists so people never have to write the lower one by hand.

#### 4.4.1 Low level: the enforced ACL

For each node *n*, the compiler produces exactly three things. Nothing else
grants reach.

1. **Peer set + allowed-IPs.**
   - *n* gets peer *p* only if some compiled rule allows traffic between *n*
     and *p* in at least one direction. Replies need keys both ways, so a
     one-way rule still makes them peers.
   - `AllowedIPs(p)` on *n* = *p*'s `/32` and `/128`, plus any route prefixes
     *p* is allowed to serve *to n* (§12.7).
   - A peer not in the set can't handshake (§4.3). A prefix not in
     `AllowedIPs` is dropped by WireGuard before the firewall sees it.
2. **Inbound tuples.** A set of `(srcAddr, proto, dport-range)` for the
   `inet appmage` mesh zone (§7.4). Inbound on `amesh0` that doesn't match is
   dropped. ICMP echo is a tuple like any other (allowed by the default policy).
3. **Forward tuples**, only on nodes that serve routes:
   `(srcAddr, dstPrefix, proto, dport-range)` for the forward chain. Root1
   renders them as part of the routing modes (§12.7).

Enforcement sits at the destination (inbound and forward). The source side needs
no egress filter: a packet the destination drops never reaches a socket, and
key distribution already removes peers with no allowed flow. These outputs are
small, deterministic and diffable. They are what `policy test` (§4.4.5)
reasons over.

#### 4.4.2 High level: groups, tags, roles and allow/block lists

The policy document people (and the Assistant) edit:

```yaml
version: 12                      # assigned by the coordinator on publish
groups:                          # built-ins are computed; custom ones list members/machines/tags
  my-devices: builtin            # per member: the machines that member owns
  admins: builtin                # account admins' machines
  members: builtin               # every member's machines
  family: { members: [anna, ravi] }
tags:                            # on machines, set by admins (or the owner for own machines)
  nas:    [nas-box]
  server: [dev-vm, build-01]
  shared: builtin                # machines joined by key, with no owner (not on a personal account)
services:                        # named port sets; built-ins plus custom
  ssh: tcp/22
  files: [tcp/445, tcp/2049]
  desktop: builtin               # the remote-desktop direct candidate (§12.5)
  web: [tcp/80, tcp/443, tcp/8000-8999]
rules:
  - allow: { from: my-devices, to: my-devices, services: any }
  - allow: { from: admins, to: members, services: [ssh, desktop, icmp] }
  - allow: { from: family, to: tag:nas, services: [files] }
  - block: { from: member:guest-ravi, to: tag:server }
tests:                           # assertions checked on every publish (§4.4.5)
  - expect: allow
    from: anna-laptop
    to: nas-box
    port: tcp/445
  - expect: deny
    from: ravi-phone
    to: dev-vm
    port: tcp/22
```

Semantics:

- Selectors: built-in groups, custom groups, `tag:<t>`, `member:<m>`,
  `machine:<m>`, and per-member `my-devices`.
- Rules are evaluated per flow `(src node, dst node, proto, port)`.
- **block always beats allow**, whatever the order. No match means deny.
- A rule can name only selectors in its own tenant. Cross-tenant reach exists
  only through grants (§12.6), never through rules.

**Roles** are ready-made rule bundles, picked in the UI instead of writing
rules. Each adds named rules marked `role:<name>`, which the UI shows and lets
you edit:

| Role | Adds |
|---|---|
| **My devices** (always on) | A member's own machines reach each other on everything. |
| **Family** | Members of `family` reach each other's `files` and printers and see published services. No SSH or desktop. |
| **Team** | Admins reach all members' machines on `ssh` + `desktop`. Members reach `tag:server` on the services the admin lists. |
| **Shared** | Everyone reaches `tag:shared` machines on the services the admin lists. |

**Allow and block lists** are the quick controls on a machine's page:

- "Allow Anna to use this computer's files": adds an allow rule.
- "Block this device from my machines": adds a block rule.

They are ordinary rules underneath. "Edit raw rules" opens the YAML for people
who want it.

**Default policy for a new account:**

- *My devices*;
- admins reach members' machines on `ssh`, `desktop` and ICMP (matches the
  rule that remote login comes with the join);
- members reach machines the admin assigned to them on the same services;
- `shared` machines are reachable by members on ICMP only until the admin adds
  services.

Other members' machines are **not** reachable by default. That matches the
account rule "members don't control other members' machines".

#### 4.4.3 Compile, version, sign, apply

1. **Publish.** An edit creates a draft. Publishing:
   1. validates the draft;
   2. runs its `tests` (all must pass);
   3. compiles it;
   4. stores it as policy `version N+1` with author and hash.

   Every version is kept. Rolling back is publishing an old version again as
   a new version.
2. **Compile.** One deterministic compiler module (`mesh-policy-compiler`, pure
   JS, no I/O) turns `(policy, tenant nodes, grants)` into each node's
   low-level outputs (§4.4.1). The same module runs:
   - in the coordinator;
   - in `policy test`;
   - in the portal's "preview changes" view, which shows per-node diffs before
     publishing.

   Same input gives the same bytes (golden tests).
3. **Sign.** Each node's map (§5.4) carries `policyVersion`, `policyHash`, the
   compiled peer set, allowed-IPs and tuples. It is signed by `appmage-signer`.
   meshd never compiles policy. It applies what was compiled and signed, which
   keeps the on-device surface small.
4. **Apply atomically on the node.** meshd applies one map *generation* at a
   time:
   1. **Widen first.** Add new peers and new allowed-IPs to WireGuard.
   2. **Swap.** Replace the mesh nft sets in one Root1 call, which is one
      `nft` transaction (all or nothing).
   3. **Narrow last.** Remove peers and allowed-IPs that are gone. Then delete
      conntrack entries for tuples that were removed (netlink, NET_ADMIN), so a
      revoked flow stops at once instead of living on as "established".
   4. **Commit.** Write the map as last-known-good (`lkg.json`) with `fsync`,
      then ack `{seq, policyVersion}`.

   If any step fails, meshd re-applies the previous LKG generation, reports
   `apply-failed` with the step, and keeps running. A node is never left half
   on one version and half on another longer than one apply (target ≤ 200 ms).
5. **Converge.**
   - The coordinator tracks, per tenant, which nodes have acked which
     `policyVersion`. The portal shows "Policy v12 applied on 4 of 5 machines;
     *nas-box* offline since 10:02".
   - An offline node gets the latest map on reconnect: `hello` carries
     `lastSeq` and `policyVersion`.
   - A delta applies only to its exact `baseSeq`. Otherwise meshd asks for the
     full map. Nodes never guess.

#### 4.4.4 Never a hiccup: last-known-good

- At boot, meshd applies `lkg.json` (signature and `seq` re-checked) before the
  agent channel is even up. Machines have the mesh as soon as the network does.
- While the control plane is unreachable, the LKG stays in force. Peers keep
  working, and disco and relays (which don't depend on the portal) keep paths
  alive. Expiry limits are in §13.4.
- An unrelated policy change never disturbs existing flows. Generations are
  applied as diffs. Peers present in both generations are untouched, and the
  nft swap keeps established flows that are still allowed.
- A policy that would cut the publishing admin's own path to a machine shows a
  warning in preview: "this removes your SSH to dev-vm".

#### 4.4.5 Policy testing and explanation

`os-cfg mesh policy test --from <machine> --to <machine> --port tcp/445`
(the same command in the Assistant's `os` tool; also on the portal) answers:

```
ALLOW  anna-laptop → nas-box  tcp/445
  policy v12 (published by Alex, 2026-12-12 10:01)
  matched: allow family → tag:nas services files   [role: Family]
  not blocked: no block rule matches
  compiled: nas-box inbound tuple (100.83.40.2, tcp, 445) present
            anna-laptop has nas-box as peer, AllowedIPs 100.83.12.7/32 …
  live:     nas-box acked v12 at 10:01:03; last handshake 14 s ago (direct)
```

- A deny names the block rule that matched, or says "no rule allows this" and
  suggests the smallest rule that would.
- `--policy draft` tests an unpublished draft.
- `--live` adds the node-side check: meshd reports whether the tuple is present
  in its applied generation. That catches a node that hasn't converged.
- The explanation comes from the same compiler (§4.4.3), so it can't disagree
  with enforcement.

### 4.5 Machines shared between tenants

A machine stays in one tenant. Sharing is a **grant**, not a second membership.
Full design: extension `mesh.share`, §12.6.

## 5. Control plane

### 5.1 Components

```
 Server side (horizontally scaled, NATS + MongoDB)                    Machine (AppMageOS)
 ┌──────────────────────────────────────────────┐                ┌──────────────────────────────────────────┐
 │ OSPortalAgentManager replicas (existing)      │   agent WSS    │ appmage-machine-agent (existing)          │
 │  + mesh coordinator module:                   │◄──────────────►│  carries mesh frames; can't read or forge │
 │    nodes, addresses, policy compile, grants,  │   (existing)   │          │ unix socket, SO_PEERCRED       │
 │    revocations, per-tenant lease              │                │          ▼                                │
 ├──────────────────────────────────────────────┤                │ appmage-meshd (appmage-mesh, 2 caps)      │
 │ appmage-signer (2 small replicas)             │                │  keys, kernel WireGuard (amesh0), prober, │
 │  map signing + every edge token               │                │  relay client, DNS stub, status           │
 │  re-checks isolation; NATS request only       │                │ appmage-meshd --role links (no caps)      │
 ├──────────────────────────────────────────────┤                │  public-link connector, on demand         │
 │ MageLink portal (existing): policy UI/API     │                │          ▲ typed calls                    │
 └──────────────────────────────────────────────┘                │ Root1 + polkit (existing): enable, nft,   │
 ┌──────────────────────────────────────────────┐   443/TCP+UDP  │  forwarding                               │
 │ appmage-edge nodes (N per region, one binary) │◄──────────────►└──────────────────────────────────────────┘
 │  mesh relay · STUN · TURN · public-link       │◄── browsers (TURN), public visitors (links)
 │  ingress + reverse-tunnel endpoint            │
 └──────────────────────────────────────────────┘
```

**Final component count.**

Server side:

| # | Component | Status |
|---|---|---|
| 1 | `OSPortalAgentManager` + mesh coordinator module | Existing service; new module |
| 2 | `appmage-signer` | New; small |
| 3 | `appmage-edge` | New; one binary, one deployment unit, scaled by adding nodes |

Existing infrastructure reused: the MageLink portal, MongoDB and NATS.

**Removed:** `netbird-management`, `netbird-signal` and `coturn`. Three
NetBird-era containers become one new edge service plus one small signer. They
leave the workspace definitions in P4 and the running hosts in the teardown
right after 0.3.0 is published (P4-AC3, P4-AC13).

Machine side:

| # | Component | Status |
|---|---|---|
| 1 | `appmage-meshd` | New package. Two processes: the privileged-capability mesh daemon and the no-capability links connector |

Existing components reused: `appmage-machine-agent` (transport) and Root1.

**Removed:** the NetBird client and `netbird.service`.

**Why the signer stays separate (the one extra server process):**

- `OSPortalAgentManager` terminates 10k+ internet-facing WebSockets and parses
  untrusted frames. A bug there must not hand over the key that decides which
  machines trust which keys, or the key that mints edge tokens.
- The signer listens on no network port. It answers only NATS requests on
  `mesh.sign` and `edge.token`.
- It independently re-checks I1 (§4.3b) and the trial rules (§9) from its own
  MongoDB read before signing.
- Its surface is a few hundred lines, so it is cheap to review and to fuzz.
- Folding it into the agent manager would remove one process, but it would
  also remove the second check on the isolation invariant.

### 5.2 Transport: the machine-agent channel

- New frame types ride the existing agent WSS:

  | Frame | Direction | Purpose |
  |---|---|---|
  | `mesh-register` | agent → portal | Register node and disco keys |
  | `mesh-map` | portal → agent | Push a signed peer map |
  | `mesh-map-ack` | agent → portal | Confirm a map was applied |
  | `mesh-call-me-maybe` | portal → agent | Hole-punch coordination |
  | `mesh-revoke` | portal → agent | Revocation |
  | `mesh-rotate` | either | Key rotation |
  | `mesh-edge-token` | portal → agent | Edge access token (relay, TURN, link connector) |
  | `mesh-status` | agent → portal | Delta inside the heartbeat |

- The machine-agent forwards them to `appmage-meshd` over
  `/run/appmage/mesh/control.sock`. meshd accepts only UID `appmage-agent`
  (SO_PEERCRED).
- Maps are signed, so the agent is transport only. A compromised agent can
  delay or drop frames, but can't forge them.
- Why not a separate gRPC endpoint like NetBird's management: the production server sits
  behind Cloudflare tunnels, which carry WebSockets but not gRPC or UDP. The
  agent WSS is already authenticated, already reconnects with backoff, and
  already runs with nobody logged in.
- Server side, the coordinator is a module of `OSPortalAgentManager`, so a
  frame is handled by the replica that holds that machine's socket. Work that
  spans a tenant goes through NATS (§13.1):
  - the replica publishes `mesh.tenant.<tenantId>.changed` when tenant state
    changes;
  - whichever replica takes the per-tenant lease rebuilds the maps;
  - maps reach each machine on the existing `agent.<machineId>.cmd` route.

  No replica holds mesh state that another can't rebuild.

### 5.3 Enrolment (no setup keys)

1. The machine joins the account as today (sign-in consent or joining key). It
   gets `agentToken` (JWT, `sub=machineId`, `subscriptionId`).
2. On first start with enrolment present, `appmage-meshd` creates three keys:
   - a WireGuard node keypair;
   - a disco keypair;
   - an Ed25519 node signing key (for rotation requests and gossip, §11.3).

   They are stored under `/var/lib/appmage/mesh/` (0600, `appmage-mesh`).
   Phase 5 seals them with `systemd-creds` + TPM2 where a TPM exists.
3. meshd sends `mesh-register {nodeKey, discoKey, signKey, posture, osVersion}`
   through the agent.
4. The portal authenticates the frame by the agent session (the token is
   already checked at `hello`). It then:
   - refuses trial tenants (§9);
   - binds the keys to `machineId` and `tenantId`;
   - assigns addresses (§8);
   - records `enrolledBy` (the member who joined, or `key`);
   - answers with the node record and the first `mesh-map`.
5. The map-signer public key is pinned by meshd at its first map (TOFU, bound
   to the resolved portal URL and the agent TLS session). Rotation then needs
   a signature by the old key (§11.4).
6. If a machine leaves the account (release, detach), the portal revokes the
   node (§11.3) and meshd wipes its keys and interface.

A user never sees a key, code or management URL. **Join = mesh.** The Settings
toggle "Use Supernet on this computer" stays, as an admin action (§7.5).

### 5.4 Peer map format

The map is canonical JSON (RFC 8785 JCS), signed with Ed25519. The signature
covers the JCS bytes.

```json
{
  "v": 1,
  "tenantId": "<subscriptionId>",
  "node": "<nodeId>",
  "seq": 4182,
  "issuedAt": "2026-12-12T10:00:00Z",
  "notAfter": "2026-12-19T10:00:00Z",
  "self": { "addresses": ["100.83.12.7/32", "fd9d:f7b6:ba59::5c1:9e02/128"], "dnsName": "studio-pc.alex" },
  "peers": [
    { "nodeId": "...", "tenantId": "<same>", "nodeKey": "<b64>", "discoKey": "<b64>",
      "addresses": ["100.83.40.2/32", "fd9d:f7b6:ba59::77:1c03/128"], "dnsName": "laptop.alex",
      "endpoints": ["192.168.50.42:41641", "203.0.113.9:41641"], "homeRelay": "r1",
      "keyNotAfter": "2027-03-01T00:00:00Z" },
    { "nodeId": "...", "tenantId": "<other>", "grantId": "g-...", "ports": [{ "proto": "tcp", "port": 445 }], "...": "..." }
  ],
  "grants": [ { "id": "g-...", "fromTenant": "...", "toTenant": "...", "notAfter": "...", "acceptedBy": ["...", "..."] } ],
  "policy": { "version": 12, "hash": "<sha256>" },
  "inbound": [ { "src": "100.83.40.2/32", "proto": "tcp", "ports": "22" } ],
  "forward": [],
  "relays": [ { "id": "r1", "host": "relay1.<domain>", "tcp": 443, "udp": 3479 } ],
  "dns": { "domain": "<mesh domain>", "records": "…" },
  "ext": { "<extensionId>": { "...": "data an extension contributes, signed with the map" } },
  "revoked": [ "<nodeKey b64>…" ]
}
```

- `seq` increases strictly per node. meshd rejects `seq ≤ lastApplied`
  (replay, §11.2).
- `notAfter` (7 days) marks a map as stale: meshd then asks for a fresh one
  first, but keeps applying it. The last-known-good never expires as a whole
  (§13.4).
- Push is incremental. A delta frame carries `{baseSeq, ops[]}` and the
  signature of the *resulting* full map, so meshd checks the outcome, not the
  delta.
- Endpoints in maps are a hint only. Live endpoint discovery goes through disco
  (§6.2), so roaming doesn't churn the control plane.

## 6. Data plane

### 6.1 Interface and fast path

- **Interface.** meshd creates `amesh0` (WireGuard, kernel) through rtnetlink
  and configures peers through generic netlink. A shipped
  `/usr/lib/systemd/network/10-appmage-mesh.network` matches `amesh*` with
  `Unmanaged=yes`, so networkd never fights over it.
  - Why not networkd `.netdev` files: peer sets change at runtime and each
    change would need a reload.
- **Listen port.** Fixed per machine: random in 41000–41999, chosen once and
  persisted. It is fixed so NAT mappings and LAN endpoints stay stable.
- **MTU** 1280 by default (safe on IPv6 paths and nested tunnels). Phase 2
  probes for 1420 when the path allows.
- **Direct path:** the kernel does everything. meshd only sets
  `endpoint = ip:port` for a peer.
- **Relayed path:** the WireGuard endpoint for that peer is set to a
  loopback UDP port owned by meshd's relay proxy, which carries packets to the
  relay over TCP/WebSocket or UDP. This is NetBird's proxy model (their eBPF
  proxy avoids the extra socket [S15]; we can adopt that in Phase 5 if profiling
  shows the loopback proxy matters).
- **Userspace fallback (boringtun):** only when the kernel has no WireGuard
  (never on our image) or on future non-Linux clients. Kept behind one trait in
  meshd, so the rest of the code doesn't know which is in use.

### 6.2 NAT traversal

- **Same-port probing.** Hole punching only works if probes leave from the
  *same* UDP port WireGuard uses, or the NAT mapping differs. Like NetBird's
  `sharedsock` [S16], meshd:
  - sends disco and STUN packets from the WireGuard port through a raw socket
    (CAP_NET_RAW);
  - receives them through a classic-BPF socket filter that matches only our
    magic header or STUN on that port.

  Every other packet still goes to the kernel's WireGuard socket.
- **Disco protocol** (Tailscale's design [S4]). Small messages are boxed
  NaCl-style between disco keys, with 24-byte random nonces and a timestamp.
  meshd drops a message older than 60 s or a nonce seen in the replay window.

  | Message | Purpose |
  |---|---|
  | `ping {txid}` | Probe one candidate |
  | `pong {txid, observedSrc}` | Reply, saying where the ping came from |
  | `call-me-maybe {endpoints}` | Ask the peer to probe these candidates |

- **Candidates:**
  - local interface addresses (LAN direct);
  - the STUN-reflexive address from our STUN on the relay host;
  - an IPv6 global address;
  - a port-mapping protocol mapping (PCP/NAT-PMP/UPnP-IGD), Phase 2b.
- **Flow:**
  1. When a peer is needed (first packet or map add), meshd sends pings to all
     known candidates.
  2. It sends `call-me-maybe` both through the relay (fast, peer-to-peer) and,
     as fallback, through the portal frame.
  3. Both sides probe at the same time. The first `pong` path with the lowest
     RTT wins.
  4. meshd switches the kernel endpoint to it.
  5. Probes continue every 5 s while the peer is active and every 60 s on the
     current path, to detect a better path or a dead one.
- **Start relayed, upgrade to direct.** As with Tailscale and Firezone, traffic
  starts on the relay at once, so there's no wait for hole punching, then moves
  to direct within seconds.
- **Hard NAT on both sides** (symmetric with random ports) can't go direct. It
  stays relayed, or uses a **peer relay**: an always-on machine of the same
  tenant with a reachable port. Peer relays are a later extension (§12.9),
  like Tailscale peer relays [S5].
- **Roaming.** meshd subscribes to rtnetlink link, address and route events.
  On a change it:
  1. drops all candidates;
  2. re-STUNs;
  3. sends `call-me-maybe` to active peers;
  4. falls back to the relay at once if the direct path dies (no pong in
     2 × RTT + 500 ms).

  WireGuard itself also roams by source address. TCP sessions over the mesh
  (SSH) survive because the mesh address doesn't change.

### 6.3 `appmage-edge`: one edge service for relay, STUN/TURN and public links

The direction (2026-12-12): one piece of infrastructure solving
several problems. `appmage-edge` is **one Rust binary, one deployment unit,
on the same nodes and ports**, scaled by adding nodes.

**Ports and protocol demultiplexing:**

| Port | What arrives | How it's split |
|---|---|---|
| **443/TCP** | TLS | By SNI. `relay.<edge-domain>` and `turn.<edge-domain>` are terminated with the edge certificate. `*.<links-zone>` is terminated with the links wildcard certificate (edge mode), or peeked and passed through (private TLS mode, §14.3). After TLS on the edge hostname, the first bytes decide: an HTTP request goes to the mesh relay WebSocket (`/mesh/relay`) or the link connector endpoint (`/links/connect`); a STUN/TURN message (first two bits `00` plus the magic cookie) goes to TURN-over-TLS. |
| **3478/UDP** | STUN, TURN, mesh relay UDP | By the first bytes: STUN/TURN messages and ChannelData go to STUN/TURN; packets with our relay magic go to the mesh relay. |
| (no relay port range) | TURN-relayed media | turn-rs relays only between allocations on the edge's own listeners, so relayed media uses 3478/UDP, 3478/TCP or 443/TCP (corrected 2026-12-14, N1-AC6) |

**Modules:**

| Module | Serves | Authenticated by | Tenant check |
|---|---|---|---|
| **(a) Mesh relay** (DERP-like) | Our machines | Edge token, scope `relay`: `{nodeKey, tenantId, grants[], exp 1 h}` | Forwards only between keys of the same tenant or a granted pair. Relay-to-relay forwarding to other edges |
| **(b) STUN** | Anyone (binding requests only) | None (standard) | n/a. Rate-limited per source |
| **(b) TURN** | Browser remote-desktop viewers now; AppMage calls later; machines only for cross-account cases | TURN REST-style credential: username `exp:tenantId:sessionId:keyId`, password `HMAC-SHA256(edgeTurnSecret[keyId], username)`. Minted by `appmage-signer` together with the session | Allocation only for the tenant in the username. Relayed peers restricted (§6.6) |
| **(c) Link ingress + reverse-tunnel endpoint** | Public visitors; our machines' link connectors | Visitors: per-link controls (§14.5). Connectors: edge token, scope `link-connector` | Routes a hostname only to the connector of the machine that owns the link |

**One token service.** `appmage-signer` mints every edge credential: relay,
TURN and link-connector tokens. They are Ed25519-signed, except TURN, whose
protocol needs a shared-secret HMAC. Edges hold only:

- the signer's **public** keys;
- the TURN HMAC secrets (rotated monthly; `keyId` in the username allows
  overlap);
- the edge and links TLS certificates;
- an mTLS identity for edge-to-edge forwarding.

No edge holds a key that can create machine trust or mint relay or connector
tokens.

**Isolation between modules inside the process:**

- `#![forbid(unsafe_code)]` in our crates. Each module is its own crate behind
  a narrow trait. No module can reach another's state.
- **Per-module budgets** (connections, bytes/s, memory) enforced by the shared
  accept loop. A flood on public links can't starve the mesh relay or TURN.
  Mesh relay traffic is scheduled first.
- **Secrets per module.** Only the links module loads the links wildcard key.
  Only TURN loads TURN secrets. Both are loaded from the secret store at start
  and never logged.
- **systemd hardening on the edge host:** dedicated user, no capabilities
  (ports bound through socket activation), `ProtectSystem=strict`,
  `MemoryDenyWriteExecute`, a syscall filter.
- **Split mode from the same package.** `appmage-edge --modules relay,turn` and
  `--modules links` can run as separate processes or on separate IPs or nodes
  with the same configuration. This is a deployment choice, not new code: for
  example, put public links on their own IPs so a DDoS on a link can't touch
  mesh relays (Q18). The default is all-in-one, with fewer moving parts.
- **Why not separate processes by default:** the modules share no secrets that
  matter across them, Rust removes the memory-corruption class that usually
  justifies process isolation, and one process keeps the demultiplexing on one
  socket. If the P5 security review decides otherwise, split mode is already
  supported.

**Relay specifics** (module a), unchanged in substance:

- frames are `{dstNodeKey, opaque WireGuard packet}`;
- one stream per node to its home edge;
- it never decrypts payloads;
- it logs counts and bytes per tenant only (§11.7);
- per-node and per-tenant rate limits and a monthly relay quota (Q9).

**Comparison that led to this design:**

| | coturn (today) | Separate relay + link edge + TURN | **`appmage-edge` (chosen)** |
|---|---|---|---|
| Deployables | 1 (TURN only) | 3 | 1 |
| Works with UDP blocked (TLS 443) | Only if TLS is configured (we run `--no-tls`) | Yes | Yes, one 443 for everything |
| Tenant-aware | No | Yes | Yes, one token service |
| Mesh relay | No | Yes | Yes |
| Capacity planning | Separate | Three pools | One pool, one autoscaling rule |

DNS-only hostnames with real open ports are required (Cloudflare tunnels carry
neither UDP nor TURN). The production server or separate hosts: Q2.

### 6.4 Edge traffic and cost at 10k installs (all modules combined)

Edge traffic is the sum of the three modules. Direct mesh traffic never
touches an edge.

`monthly edge egress ≈ relayed mesh pairs × GB/pair + TURN sessions × GB/session + link egress`

| At 10k installs | Low | Mid | High |
|---|---|---|---|
| Mesh nodes (installs using the mesh with ≥ 2 machines) | 15% → 1,500 | 30% → 3,000 | 50% → 5,000 |
| Relayed pairs (5 / 10 / 15% after hole punching) | 75 | 300 | 750 |
| **(a) Mesh relay** (5 / 20 / 100 GB per relayed pair) | 0.4 TB | 6 TB | 75 TB |
| **(b) TURN**: browser remote-desktop viewers that need TURN (~20% of browser sessions), 500 / 2,000 / 8,000 such hours a month at ~1.5 GB/h | 0.75 TB | 3 TB | 12 TB |
| **(c) Links** (§14.9) | 0.5 TB | 5 TB | 100 TB |
| **Total edge egress per month** | **~1.7 TB** | **~14 TB** | **~187 TB** |

Remote desktop between an account's own machines goes over the mesh (§6.7). It
adds nothing to TURN, and at most a relayed-pair share to (a).

**Combined cost model.**

- Edge compute is TLS, copying and per-packet forwarding. One 2–4 vCPU node
  carries ≥ 2 Gbit/s of relay or TURN and ~1–2 Gbit/s of TLS link traffic
  (PF12). Traffic volume, not CPU, sets the size.
- **Minimum footprint for no single point of failure:** 2 edge nodes in each of
  2 regions (4 small flat-traffic hosts). Mid (~14 TB/month, ~43 Mbit/s
  average) fits comfortably inside the included monthly traffic of 4 such
  hosts.
- **High** needs either more nodes (each adds its included traffic) or quotas.
  It is driven by a few heavy users of links and relayed file traffic, which is
  why per-account quotas (Q9, Q16) and peer relays (§12.9) exist.
- **What the combined design saves** over separate relay, link-edge and coturn
  pools: one pool's spare capacity covers another's peaks. One minimum-HA set
  (4 nodes) instead of three (up to 12). One certificate, monitoring and
  deployment pipeline.
- Hyperscaler per-GB egress would make the high case expensive. Edges belong on
  flat-traffic hosts.
- Edges report bytes per module and per tenant (counts only). Phase 2 measures
  real relayed and TURN shares and replaces these assumptions.

### 6.5 Control-plane load

- Tenants are small (Free 5 machines, Pro 25). A map is about 25 entries ×
  ~300 B, so ~8 KB.
- Building and signing a tenant's maps takes well under 50 ms.
- At 10k mesh nodes, a full fleet re-sign (signer key rotation) is ~10k
  signatures: about a second of CPU.
- The heavier event is a reconnect storm after an outage: 10k WSS
  reconnects. The existing jittered backoff (5 s → 300 s) applies. Maps are
  resent only if `seq` changed (the agent sends `lastSeq` in `hello`).
- Storage is `ospMeshNodes`, `ospMeshPolicies` (versions), `ospMeshGrants` and
  `ospMeshEvents` collections in the portal's existing MongoDB. No new database.
- Scaling and failure handling of every server component: §13.

### 6.6 TURN in `appmage-edge`, and removing coturn

**Who still needs TURN after this design:**

- **browser viewers** (the portal's web viewer on a phone or another person's
  computer), which can't join the mesh;
- **cross-account sessions** (an admin helping another account, until
  `mesh.share` covers it);
- **voice/telephony** clients (the VoIP stack's WebRTC legs);
- later, **AppMage calls**.

Our machines talking to each other inside one account never need TURN (§6.7).

**Options evaluated (2026-12):**

| Option | Licence | Fit | Gaps / risk |
|---|---|---|---|
| Keep **coturn** | BSD-3 | The most complete TURN server; RFC 5766/8656, TCP/TLS/DTLS | A second deployable and config language. Not tenant-aware (only shared-secret REST credentials). We run it `--no-tls` today, so browsers on UDP-blocking networks fail. Can't share 443 with the relay and links without a separate IP |
| **webrtc-rs `turn`** crate [S20] | MIT/Apache-2.0 | Pure Rust, has a server module with allocation management. Same ecosystem as str0m and webrtc-rs | Production use at scale isn't documented. TCP/TLS listener coverage must be verified |
| **turn-rs** (`turn-server` crate) [S21] | MIT in 4.x (docs.rs lists GPL-2.0-or-later for 3.x: pin ≥ 4 and verify the LICENSE file) | Pure Rust, built as a forwarding server with high per-thread throughput claims, metrics and hooks | Single main maintainer. Embedding as a library rather than a server needs checking |
| **Firezone relay** (Apache-2.0) [S12][S22] | Apache-2.0 | Production Rust STUN/TURN. Sans-IO; eBPF data path | Supports channel binding but **not** DATA-indication relaying, and is built for its own clients. Browser compatibility is a risk |

**Recommendation: remove coturn, gated on a test matrix.** Build TURN as
module (b) of `appmage-edge`:

- Use **webrtc-rs `turn` as the first candidate** (licence and ecosystem match
  our str0m/webrtc stack), with **turn-rs 4.x** as the alternative. Phase 0
  picks one by the matrix below.
- Keep the TURN protocol inside the crate. Our code is the glue: credentials,
  tenant check, restricted peers, budgets, metrics, and the 443 demultiplexer.

**Restricted relayed peers** (coturn's `denied-peer-ip` hardening, made the
default): TURN allocations may relay only to public unicast addresses. Never
to:

- RFC 1918, loopback or link-local;
- CGNAT 100.64/10 or the mesh ULA;
- the edge's own addresses or other edges.

This stops TURN being used to reach internal services.

The edge enforces this on relayed data, not on permissions. A permission is
for a peer IP and ignores the port (RFC 8656 §9). WebKit's Rice sends port 0
and turn-rs, which keys permissions by the peer allocation's port, refused it
with 403 (ice-edge failure, 2026-12-15). So a signed CreatePermission for an
edge IP is granted whatever its port. Data still reaches only another
allocation of the same tenant on this edge. A peer IP that is not one of the
edge's addresses is still refused, and the edge's own IP on a port no
allocation holds leads nowhere. See
[WebKit WebRTC](webkit-webrtc.md#ice-edge-failure-root-cause-edge-permissions-2026-12-15).

**Gate before coturn is removed** (P2-AC11). The browser matrix must pass:

| | UDP | TCP | TLS on 443 |
|---|---|---|---|
| Chrome / Chromium (incl. our WebKitGTK viewer) | ✓ | ✓ | ✓ |
| Firefox | ✓ | ✓ | ✓ |
| Safari (macOS, iOS) | ✓ | ✓ | ✓ |

Each cell is a forced-relay remote desktop session (`iceTransportPolicy:
relay`) that holds 30 min at 1080p, with tenant-mismatch credentials refused.
**No coturn fallback (2026-12-14, Q19).** Edge TURN replaces coturn for
every consumer: remote desktop, device channels and voice/telephony. If a cell
fails, the edge is fixed; there are no dual paths and no compatibility shims.
coturn leaves the workspace in P4 (P4-AC3) and the dev host and the production server in the
teardown right after 0.3.0 is published (P4-AC13).

### 6.7 Remote desktop over the mesh

When both ends are machines of the same account with the mesh up, remote
desktop runs over the mesh. That holds whether the mesh path is direct or
relayed:

- The remote-session worker and an AppMageOS viewer (the WebKitGTK MageLink
  viewer) gather ICE candidates **only on `amesh0`**
  (`mesh-only` ICE mode). No TURN servers are passed. Media then flows inside
  WireGuard: direct when the mesh is direct, through the edge's mesh relay when
  the mesh is relayed.
- The policy layer must allow the viewer's machine the `desktop` service on the
  target (§4.4.2). The default policy allows it for admins and for a member's
  own and assigned machines. `policy test` explains a refusal.
- Signalling and authorisation are unchanged: the agent path,
  `remoteLogins`, Root1.
- **Fallback:** if the mesh is down on either end, or the viewer is a browser
  or in another account, the existing path applies (direct ICE, then TURN from
  `appmage-edge`).

One encrypted path and one relay pool serve both mesh traffic and in-account
desktop sessions.

## 7. OS integration

### 7.1 Units and identities

- **`appmage-meshd.service`** (system):
  - user `appmage-mesh` (sysusers.d);
  - `AmbientCapabilities=CAP_NET_ADMIN CAP_NET_RAW`, `CapabilityBoundingSet=` the same.
    `CAP_NET_ADMIN` configures the WireGuard interface, routes and nftables.
    `CAP_NET_RAW` is only for same-port probing (§6.2): one raw IPv4 UDP socket
    whose classic-BPF filter, attached before the first read, passes only STUN
    (destination port 41641, the STUN magic cookie at payload offset 4). meshd
    sends and receives disco checks from WireGuard's own port through it, so
    the NAT mapping it learns is the one WireGuard uses. It never sees
    WireGuard traffic or any other datagram. Without the capability meshd stays
    relay-only and `status` says why (`relay.disco_off`);
  - `NoNewPrivileges=yes`, `ProtectSystem=strict`, `ProtectHome=yes`, `PrivateTmp=yes`;
  - `StateDirectory=appmage/mesh`, `RuntimeDirectory=appmage/mesh`;
  - `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK AF_PACKET`;
  - `SystemCallFilter=@system-service @network-io`;
  - `MemoryDenyWriteExecute=yes`;
  - `Restart=always`, `WatchdogSec=30`.

  **What the watchdog checks (P2 close-out, 2026-12-14).** A stalled kernel call must not
  look like a hung meshd. WireGuard's generic netlink and rtnetlink requests wait on the
  kernel's RTNL lock, and a wedged Wi-Fi driver can hold that lock for minutes. When that
  happened on `remote-vm`, the watchdog killed meshd three times, the peer fell back to the relay,
  and restarting meshd could not help. The rules:
  - **W1.** The watchdog ping runs on its own thread and never takes the service lock or
    makes a kernel call. It sends `WATCHDOG=1` while the service tick has completed within
    the last 5 min (`STALL_MAX`). A real deadlock still stops the pings, after 5 min plus 30 s.
  - **W2.** The tick, which does the kernel reads and the activity and endpoint checks, runs
    on its own thread every 10 s.
  - **W3.** A status request waits at most 2 s for the service lock. Past that, `status`
    returns the snapshot from the last tick, marked `"stale": true` with its age. Other read
    requests answer `busy`. A blocked kernel call never hangs `os-cfg mesh status` or the
    Settings page.
  - **W4.** Each netlink request socket sets SO_RCVTIMEO to 10 seconds.
    A lost reply therefore produces a receive error. The kernel can also
    wait for the RTNL lock inside `sendto`. The receive timeout cannot
    interrupt that wait. W1–W3 cover that case.

  Test: `a_blocked_kernel_call_stops_neither_the_watchdog_nor_the_status_socket`.

  It is not enabled by default (preset). It starts when enrolment state exists,
  and Root1 reconciles it at boot the same way it does `netbird.service` today.
  meshd does **not** resolve the portal URL. It doesn't need it: control
  arrives through the agent, and relay hosts come from signed maps.
- **`appmage-meshd-links.service`**, the public-link connector (§14.3). Same
  package and binary (`appmage-meshd --role links`), separate process:
  - user `appmage-link`, **no capabilities**;
  - `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6`, the same sandboxing;
  - `SystemCallFilter=@system-service @network-io` minus `@privileged`;
  - started on demand when the device has a live link, stopped when it has
    none;
  - talks to meshd only over a status socket, and never reads mesh keys.

  **Why a separate process and not a thread in meshd:** it carries traffic from
  anonymous internet visitors. It must never share an address space with the
  process that holds `CAP_NET_ADMIN` and the WireGuard private key. Keeping it
  in the same package gives one build, one version and one update.
- **`appmage-edge`** is hosted infrastructure on edge nodes, not an OS
  unit.

### 7.2 Privilege boundary

| Action | Path |
|---|---|
| Read status, peers, paths | meshd status socket (read-only, group `appmage-mesh-read`, which the session runtime's UID joins) → `MeshRpc.status` |
| Enable or disable the mesh on this computer, leave | Settings → `MeshRpc` → session agent + elevation token `mesh.manage` → Root1 `MeshSetEnabled` (polkit `org.appmage.mesh.manage`, `auth_admin_keep`) → meshd control socket (accepts mutations from UID 0 only) |
| Exit node, subnet routes, Wake-on-LAN relay, any extension that changes forwarding | Same chain. Root1 renders forwarding and NAT through `firewall.py` ([firewall spec](firewall-and-supernet-routing-policy.md)) |
| Apply map, rotate keys, punch holes | meshd alone, from signed frames; no human action |

meshd never runs as root. Root1 never sees keys.

### 7.3 DNS (systemd-resolved)

- meshd serves a stub resolver on `100.100.100.100:53` and
  `[fd9d:f7b6:ba59::53]:53` (both bound on `amesh0`). It answers only the mesh
  domain from the signed map.
- It calls resolved over D-Bus:
  - `SetLinkDNS(amesh0, stub)`;
  - `SetLinkDomains(amesh0, [("<mesh domain>", routingOnly=true)])`;
  - `SetLinkDefaultRoute(amesh0, false)`.

  This needs a polkit rule allowing `appmage-mesh` the resolve1 link actions
  for `amesh*` only.
- So mesh names never reach public DNS, and other DNS never reaches the stub.
- Names: `<machine>.<member>.<mesh domain>`. Short forms `<machine>.<member>`
  and `<machine>` work through the routing domain's search entry. Name clashes
  get a `-2` suffix, decided by the portal. Releasing or removing a machine
  frees its name: the revoked node keeps its id (and records the former name),
  so the same computer joining again gets the plain name back. A disconnect or
  a leave keeps the name, because that node may come back.
- The mesh domain is Q1. Options:
  - `appmage.internal` (`.internal` is reserved by ICANN for private use, 2024);
  - a delegated subzone of a domain we own.

  Don't use a bare `.appmage`: it isn't reserved, and a future public TLD
  delegation would collide.

### 7.4 Firewall defaults

- `amesh0` is its own zone in `inet appmage`.
- **Inbound default: drop**, except:
  - established/related;
  - ICMP and ICMPv6 echo from mesh peers;
  - the compiled inbound tuples `(src addr, proto, port)` (§4.4.1).
- meshd sends the compiled set to Root1 as typed data (`FirewallSetMeshAcl`)
  on each map change. Root1 updates the named set elements atomically. No nft
  syntax crosses the boundary, as the firewall spec requires.
- Forwarding through `amesh0` stays off unless the exit-node or subnet-route
  extension is enabled.
- The public interface stays at "zero unsolicited inbound". The listen port
  doesn't need to be open: hole punching works outbound-first. A LAN peer can
  reach it directly because the public-interface rules allow established
  traffic and the LAN allow rule. LAN reach to the listen port is open only to
  RFC 1918 or ULA sources (Q11).

### 7.5 Settings, Quick Settings and agents

- **Settings › Online Accounts › AppMage Account › Supernet** shows:
  - on/off (admin);
  - this computer's mesh name and addresses;
  - peers, each with online state, path (direct, relayed via r1, peer relay),
    RTT and last handshake;
  - the relay in use;
  - a **Topology** view (§12.10).
- **Quick Settings** keeps the existing Supernet tile.
- os-cfg group `mesh` (one `CliGroup` spec, §12.12) gives the same reads and
  actions to os-cfg and the Assistant's `os` tool, with a parity test.

### 7.6 Status object

`OSSupernet` becomes a thin reader of meshd. The NetBird fields
(`needsLogin`, `pendingSetup`, `serviceEnabled`) and `_netbirdStatus` are
removed, not kept for compatibility:

```json
{ "enabled": true, "state": "connected", "label": "Connected",
  "addresses": ["100.83.12.7", "fd9d:f7b6:ba59::5c1:9e02"], "name": "studio-pc.alex",
  "peersOnline": 3, "paths": { "direct": 2, "relayed": 1, "peerRelay": 0 },
  "policy": { "version": 12, "applied": true }, "lkg": false, "controlReachable": true, "error": null }
```

`state` is one of:

| State | Meaning |
|---|---|
| `disabled` | The mesh is off on this computer |
| `enrolling` | Keys registered, waiting for the first map |
| `connected` | Normal |
| `degraded` | Running on last-known-good, or relay-only |
| `revoked` | This node was revoked |
| `error` | Something failed; `error` says what |

The heartbeat `supernet` field carries the same object. Settings, Quick
Settings and the portal machine page are updated to it in Phase 1.

## 8. Addressing

- **IPv4.** Allocated from `100.64.0.0/10` (CGNAT space; same choice as
  Tailscale and our NetBird). Addresses are **unique across the whole
  service**, not per tenant. That keeps shares simple (a shared node's address
  can't clash with a recipient's). 4.19 M addresses is plenty for 10k–1M
  machines. NetBird's addresses are not carried over (no backward
  compatibility). Allocation is sparse random, so addresses don't reveal enrolment
  order or tenant size.
- **IPv6.** One ULA /48 for the service (RFC 4193 random global ID, generated
  once and recorded in the spec when chosen: **`fd9d:f7b6:ba59::/48`**, chosen
  2026-12-13). Node addresses are the /48 plus 80 random bits.
- **Isolation never depends on addresses.** It depends only on I1.
- **Subnet routes and Machines VMs.** A node advertising a route gets that
  prefix in its `AllowedIPs` in permitted peers' maps. The portal refuses
  overlap with the mesh ranges and with another advertised route in the same
  tenant.
- **Trial network ACL.** The `cloud-try-compute-pool` §9.4 rule that drops the
  "NetBird/mesh range" must name both `100.64.0.0/10` (already covered by the
  CGNAT drop) and the mesh ULA /48.

## 9. Trial isolation

Trial machines enrol into the Trials account with the `Trial` profile
(cloud-try-compute-pool §9.3). They can never join
a mesh. Four independent locks:

1. **Portal.** The Trials account has `mesh.disabled = true`, and that flag
   can't be changed through any RPC: it is set by tenant kind `trials`.
   The coordinator module's `register` refuses machines of a `trials` tenant, and machines
   whose profile is `Trial`, with code `mesh-not-allowed`.
2. **Signer.** `appmage-signer` refuses to sign any map whose `tenantId` is a
   `trials` tenant, and any grant naming one.
3. **Edge.** `appmage-signer` never mints edge tokens (relay, TURN for machines, link connector) for `trials` tenants.
   A trial desktop session's viewer and worker get TURN in a realm of their own session
   (`flow.t.<sessionId>`, P4-TURN-4), never in a realm of the trials account.
4. **OS.** The `Trial` profile masks `appmage-meshd.service`. A trial guest also
   has no admin rights, so Root1 `MeshSetEnabled` is refused.

The trial guest network ACL (dedicated hosts) also drops the mesh ranges
(§8), so even a mesh-enabled host running trials can't be reached from a trial
VM over the host's `amesh0`. Acceptance: P1-AC12 and P2-AC9.

## 10. Performance contract

Every target has a measurement. `just mesh-bench` (a new recipe in
`scripts/just/`, added in Phase 0) runs them between two named instances and
writes JSON results to `.runtime/mesh-bench/`.

| # | Metric | Target | How measured |
|---|---|---|---|
| PF1 | Direct-path data plane | Kernel WireGuard; zero userspace copies | `amesh0` reports `wireguard` kind; meshd CPU < 1% during PF3 |
| PF2 | Direct connection rate | ≥ 90% of active peer pairs direct within 30 s (Tailscale reports "well north of 90%" [S4]) | Path-type counters in heartbeats (no addresses); fleet-wide daily ratio |
| PF3 | Throughput, direct | ≥ 90% of raw underlay `iperf3` TCP throughput on 1 GbE (≥ 900 Mbit/s); ≥ 80% of kernel-WG-to-kernel-WG baseline on 10 GbE | `iperf3 -P1` and `-P4` underlay vs `amesh0`, 30 s, 5 runs, median |
| PF4 | Added latency, direct | ≤ +0.5 ms RTT p50 and ≤ +1 ms p99 over underlay on LAN | `ping -c 200` underlay vs mesh |
| PF5 | Added latency, relayed | ≤ (RTT A→relay + relay→B) + 5 ms p95 | Force-relay mode, `ping -c 200` |
| PF6 | Throughput, relayed | ≥ 200 Mbit/s per pair over TCP/443 on a 2 vCPU relay; ≥ 400 Mbit/s over UDP | `iperf3` in force-relay mode |
| PF7 | New peer reachable | Enrolled → pingable by tenant peers ≤ 5 s p95 (relayed first packet); direct upgrade ≤ 10 s p95 | Bench script enrols a fresh node and times first echo reply and first direct path |
| PF8 | Cold start | `appmage-meshd` start → tunnels up to known peers ≤ 2 s on LAN | Boot-timing marks `mesh-start` and `mesh-first-handshake` |
| PF9 | Idle cost | Average CPU < 0.1%, RSS ≤ 25 MB, ≤ 1 wake-up/s with no traffic | `just profile-session-services measure`-style sampling of meshd for 10 min |
| PF10 | Busy cost | meshd CPU ≤ 2% at 1 Gbit/s direct; ≤ 1 core at 400 Mbit/s relayed | `pidstat` during PF3 and PF6 |
| PF11 | Roaming | Direct path back ≤ 2 s p95 after address change; relayed within 1 s; SSH session survives | Bench toggles the underlay (`ip link down/up`, switch Wi-Fi ↔ wired on the test laptop) during `ssh … 'while :; do date; sleep 0.2; done'` |
| PF12 | Edge capacity | One `appmage-edge` node on 2 vCPU: ≥ 2 Gbit/s aggregate relay or TURN, ≥ 10k idle relay streams, ≥ 1 Gbit/s of TLS link traffic, ≤ 1 GB RSS; under a link flood, relay p99 latency rises ≤ 2 ms (module budgets) | Edge load harness (synthetic nodes, TURN clients, HTTP load) |
| PF13 | Revocation | Online peers drop a revoked node ≤ 10 s p95 (§11.3) | Bench revokes a node and times the first failed handshake from each peer |
| PF14 | Control plane | Map build + sign ≤ 50 ms per tenant p95; 10k-node reconnect storm settles ≤ 5 min with no production server overload | Portal metrics; synthetic agent harness |

**PF7: one resend of an unanswered relayed handshake.** A peer's first handshake initiation can
reach an edge before the new node's stream exists there. The edge drops it, and WireGuard
retries only after 5 s, which gave a 5.7 s first echo. So meshd sends a relayed initiation a
second time when nothing came back from that peer within 1 s
(`an_unanswered_handshake_initiation_is_sent_once_more_after_1_s`). The cost is at most one
extra 148-byte relay frame per handshake attempt, and none for an answered one. A peer whose
copy did arrive refuses the duplicate as a replay (same TAI64N), so it costs that peer one MAC
check. A copy older than WireGuard's REKEY_TIMEOUT (5 s) is dropped, never resent, and so is
every copy that went out on a stream that has since been lost
(`an_initiation_older_than_rekey_timeout_is_never_resent`). At 10k nodes a full reconnect
storm adds at most one frame per handshake, so it doesn't change the §6.4 relay estimate.

**Bench plan on our machines:**

- `default` (QEMU VM behind SLIRP NAT): a real NAT case. SLIRP limits
  throughput, so PF3 isn't measured here. Ping always fails under SLIRP, so the
  bench uses its own UDP echo for underlay RTT.
- `laptop` (installed hardware on the LAN): direct LAN pair with `remote-vm` or the
  host; Wi-Fi roaming (PF11); PF3 on 1 GbE.
- `remote-vm` (remote dev VM on another network): the WAN hole-punching case for PF2
  and PF7, and force-relay PF5 and PF6.

Pairs run: `laptop↔default`, `laptop↔remote-vm`, `default↔remote-vm`, each direct and
force-relayed. The same matrix runs against NetBird first (Phase 0) to give the
"no regression" baseline: PF3–PF7 and PF11 must be equal or better than NetBird
on the same pairs before cutover (P2-AC6). Benchmarks follow the instance
reservation protocol.

## 11. Security contract

### 11.1 Rule: no regression from NetBird

Each NetBird protection gets an equal or stronger replacement before cutover:

| NetBird today | Replacement |
|---|---|
| WireGuard end-to-end | Same (kernel WireGuard) |
| Policy-filtered peer lists | I1 + signer + on-device check (§4.3) |
| Setup keys | Removed; enrolment through an authenticated join |
| Peer login expiry | Key lifetime + rotation (§11.4) |
| Peer removal on offboarding | Revocation ≤ 10 s online, gossip offline (§11.3) |
| Posture checks | Posture hooks (§11.6) |
| Relay and TURN auth by HMAC | Edge tokens from one signer, bound to key and tenant; TURN credentials tenant-scoped with restricted peers (§6.3, §6.6) |

### 11.2 Threat model

| Threat | Effect without defence | Defence | Residual risk |
|---|---|---|---|
| **T1. Node private key stolen** (disk image, backup, root on the machine) | Attacker impersonates that node from anywhere | Keys 0600 under `appmage-mesh`; excluded from backups and home sync; TPM2-sealed with `systemd-creds` in Phase 5; key lifetime 90 days with automatic rotation; the admin can revoke from the portal or Settings; the edge token is bound to the key and needs a live agent session to renew | Root on the machine before Phase 5 can copy the key. Revocation bounds the damage (PF13) |
| **T2. Agent token stolen** | Attacker registers a new key for that machine | `mesh-register` for an already-registered machine needs a `mesh-rotate` signed by the current node signing key. A re-register without it needs admin approval in the portal (machine page shows "key replaced"). Every key change is in the audit log | Admin approval fatigue |
| **T3. Portal web process compromised** | Could try to put a foreign key into a tenant's maps | Separate `appmage-signer` re-checks I1 (§4.3b); meshd re-checks (§4.3c); **Mesh Lock** (Phase 5, opt-in per tenant): a new node key must also be signed by a lock key held on an existing trusted device of the tenant, so the portal alone can't add a node | Without Mesh Lock, a compromise of both the portal and the signer can add a node to a tenant. That is the same trust as any hosted control plane, and the same as NetBird today |
| **T4. Signer key stolen** | Forged maps for any tenant | Key held only by `appmage-signer` (Q12: separate host or sealed key); rotation chain; meshd pins the signer at enrolment; Mesh Lock limits damage | As T3 |
| **T5. Replay of old maps or frames** | Re-adding a revoked peer; rolling back ACLs | Map `seq` strictly increasing per node; `notAfter`; meshd keeps `lastSeq` on disk; disco messages carry nonce + time (60 s window); WireGuard's TAI64N handshake timestamps and counter window stop handshake and data replay | None known |
| **T6. Malicious peer inside a tenant** (a member's compromised machine) | Scans and attacks other tenant machines | ACL default denies other members' machines (§4.4); inbound drop by default; AllowedIPs binding stops source spoofing; per-node relay rate limits; service records are signed per node, and OmniSearch shows the publishing device | Reach that ACLs allow is reachable by design |
| **T7. Malicious relay or network on path** | Reads or changes traffic | WireGuard end-to-end encryption; relay sees only key IDs and sizes; disco messages boxed; endpoints can be lied about only to cause failed probes | Traffic analysis (sizes, timing) at the relay |
| **T8. Cross-tenant through the relay** | Frames forwarded to another tenant's key | Relay checks token tenant and grants; even if bypassed, the target has no peer entry, so WireGuard drops the handshake (I1) | None |
| **T9. DoS on the control channel or a production server outage** | No new peers or changes | Existing tunnels need no control plane; the last-known-good map stays in force; disco and call-me-maybe go peer-to-peer and via relay (§13.4); server components are replicated (§13.1) | New enrolments and revocations wait for the production server |
| **T10. Local unprivileged user on a mesh machine** | Changes mesh config, reads keys | meshd mutations accepted only from UID 0 (Root1) and the agent UID for signed frames; keys unreadable; status socket read-only | Can use the mesh like any local network, as with any VPN |
| **T11. Trial guest reaching a mesh** | Lateral movement from an anonymous trial | §9 four locks + trial ACL drops mesh ranges | None known |

### 11.3 Revocation

- **Triggers:** machine released or removed, member removed from the account,
  key replaced, posture failure, quarantine, admin "Disconnect this device".
- **The portal:**
  1. marks the node revoked;
  2. bumps `seq` for every tenant peer and pushes maps without the node, plus
     the key in `revoked[]`;
  3. tells the relay to drop the node's stream (NATS KV `edge_revoked`, which
     every edge watches);
  4. stops minting its edge tokens.

  Step 3 is never dropped. The revoke marks the node `edgeRevokePending` in
  the store. That is a durable outbox: any coordinator replica, including
  one that starts later, retries the write (1 s doubling to 60 s, plus a sweep
  every minute) until it lands, and logs each failure at error level as an
  `ALERT`. Until it lands, the node's open relay stream lives at most until
  its relay token's `exp` plus the edge's 2 h renewal grace (§13.4); the
  node can't open a new stream after `exp`. Edges and mesh-core refuse any
  relay token whose `exp − iat` is over **1 h**
  (`MAX_RELAY_TOKEN_LIFETIME_S`), so the worst case with NATS writes failing
  the whole time is **3 h** (decided 2026-12-13: the grace was cut
  from 24 h to 2 h for this). Peers drop the node within PF13 regardless
  (step 2): the relay only forwards WireGuard packets that peers no longer
  accept.
- **Each peer's meshd** removes the WireGuard peer at once. That drops the
  sessions: a removed peer's keys are wiped from the kernel.
- **Target:** ≤ 10 s p95 for online peers (PF13).
- **Offline peers:** a revocation is a small record signed by the signer:
  `{nodeKey, revokedAt, tenantId}`. Online peers pass it on to peers they meet
  through disco and relays.
- **A machine that was offline:** when it comes back, meshd first applies any
  revocation it gets (from a fresh map or from gossip), and only then
  re-enables paths.
- **The kernel can't refuse one peer's handshake selectively.** So a revoked
  key that a machine still lists in its last-known-good stays usable *to that
  machine* until:
  - the revocation reaches it (map or gossip); or
  - the key's `keyNotAfter` passes (at most 90 days, §13.4).

  This is the residual window when both the portal and every online peer are
  out of reach. Key lifetime is Q3.

### 11.4 Key rotation

- **Node key:** a 90-day lifetime, rotated automatically at 60 days, and on
  demand. meshd:
  1. creates a new WireGuard and disco key;
  2. signs `mesh-rotate {old, new}` with the node signing key;
  3. sends it to the portal.

  The portal pushes maps with both keys valid for 10 minutes, then only the new
  one. No user action, no traffic loss (peers switch on the next handshake).
- **Signer key:** a new key is announced in a map signed by the old key, both
  are valid for 7 days, then the old key is dropped.
- **Edge tokens:** one hour, renewed over the agent channel. TURN secrets on edges rotate monthly with a `keyId` overlap.

### 11.5 Least-privilege split

| Process | Runs as | Can | Cannot |
|---|---|---|---|
| `appmage-meshd` | `appmage-mesh` + NET_ADMIN, NET_RAW | Configure `amesh0`; raw-socket probes; serve DNS stub | Read homes; run commands; change firewall or forwarding (goes through Root1) |
| `appmage-meshd --role links` | `appmage-link`, no capabilities | Carry link streams to `127.0.0.1:<port>` or the user's folder socket | Touch `amesh0`, keys or firewall; reach LAN hosts |
| `appmage-machine-agent` | `appmage-agent` | Carry frames | Read keys; forge maps |
| Root1 | root | Enable/disable, firewall sets, forwarding, NAT | Read mesh keys (never sent to it) |
| Session runtime / Settings | user | Read status; request admin actions through elevation + polkit | Anything else |

### 11.6 Device posture hooks

- meshd includes a posture block in `mesh-register` and in heartbeats:

  | Field | Example |
  |---|---|
  | `osVersion` | 0.3.0 |
  | `buildChannel` | release, dev |
  | `secureBoot` | true |
  | `tpm` | present |
  | `quarantine` | state from [endpoint-security-and-quarantine](endpoint-security-and-quarantine.md) |
  | `meshdVersion` | — |

- The portal evaluates tenant posture rules. Defaults:
  - quarantined → excluded from all maps;
  - `buildChannel=dev` → allowed (the developers' fleet).

  Admins can require a minimum OS version.
- Posture is a hook (extension point `posture`, §12.1), so new checks are added
  as extensions. A failed check acts as a revocation with a user-visible
  reason.
- Claims are self-reported. TPM attestation of boot state is later work.

### 11.7 Audit log without personal data

- `ospMeshEvents` records:
  - enrol, key rotate, key replace, revoke;
  - ACL change, grant create, accept or expire;
  - posture fail, relay quota hit, Mesh Lock sign.
- Each event has `{ts, tenantId, actor (pseudonymous member id or "system"), machineId, event, result}`.
- **Not logged:** public IP addresses, endpoints, DNS queries, traffic
  contents, peer-to-peer flow records.
- Relay logs: per-tenant byte counters only.
- Kept 180 days. Visible to the tenant admin on the portal and through
  `os-cfg mesh audit` (read, admin).

### 11.8 Testing and review gate

- **Unit and property tests:** I1 property tests (§4.3); map JCS
  canonicalisation and signature round-trips; `seq` and replay rejection; ACL
  compiler; address allocator (no duplicates, sparse).
- **Fuzzing:** `cargo-fuzz` targets for the map decoder, the delta decoder,
  disco message parsing, STUN parsing, relay frame parsing, the 443/UDP demultiplexer, TURN message handling (on top of the crate's own tests) and edge token
  parsing. Each target runs at least 30 CPU-minutes in CI per change, plus a
  24 h campaign before each phase gate. Crashes and timeouts block.
- **Protocol tests:** a scripted harness with a fake portal and N meshd
  instances in network namespaces. Covers NAT types (full-cone, restricted,
  symmetric via `nft` SNAT rules), UDP blocked (TCP/443 only), MTU blackhole,
  roaming, revocation and portal-down.
- **Live tests:** on `default`, `laptop` and `remote-vm` (§10).
- **Security review gate:**
  - before the mesh is offered beyond the developers' own accounts (P5-AC7): an independent review of
    the control protocol, signer, meshd privilege boundary and relay, by an
    agent with no prior context on the code, plus a maintainer's sign-off;
  - an external audit is recommended before claiming "audited" (Q13);
  - findings rated High or above block rollout.

## 12. Built-in features as extensions

### 12.1 Extension model

The core (meshd + the coordinator module) only does keys, maps, paths, ACL enforcement
and DNS plumbing. Every feature is an **extension**: a small module with a
manifest. It plugs into fixed extension points and never changes the core.

```
mesh-extensions/<id>/
  manifest.json       id, version, summary, owner docs link, kind(s), permissions,
                      extension points used, default on/off, phase
  portal/index.js     policy schema + contributions to maps (runs inside the coordinator module)
  os/index.js         session- or system-side behaviour (system-ui-server service)
  cli.js              its CliGroup spec, `os-cfg mesh <id> …` = `os mesh <id> …`
  docs/               app-style guide, linked from the agent topic `agent.mesh`
  tests/
```

**Extension points** (stable, versioned with the map `v`):

| Point | Side | What it can contribute | Example |
|---|---|---|---|
| `policy` | portal | ACL rules compiled by the core into maps and nft sets | per-port ACLs, SSH |
| `dns` | portal | DNS records in the tenant zone | MagicDNS, service names |
| `services` | os → portal | Signed service records `{name, proto, port, kind, label}` a node publishes; the core puts them in permitted peers' maps under `ext` | discovery, OmniSearch |
| `routes` | portal + Root1 | Prefixes a node advertises; Root1 does forwarding and NAT | subnet routes, exit node, Machines VMs |
| `messages` | os | Small authenticated messages between nodes over `amesh0` on one core port (`mesh-bus`, TCP 41900, length-prefixed JSON). The sender is proven by the WireGuard source address (§4.3 step 5). The core routes by `ext` id | Wake-on-LAN, file-drop offers, clipboard |
| `posture` | os → portal | Posture fields and evaluation rules | min OS version, quarantine |
| `ui` | os | A section in Settings › Supernet and OmniSearch providers | topology, shares |

**Manifest permissions** are declared and enforced:

- `ports` (which inbound ports the extension may open through `policy`);
- `routes`;
- `messages`;
- `root1:<action>` (each must name an existing polkit action);
- `dns`;
- `services`.

The portal admin page lists each enabled extension and what it may do. The core
refuses a contribution outside the manifest. Extensions never see private keys,
never change the WireGuard config directly, and can't add peers. **I1 is
enforced by the core and signer after extensions contribute.** Only the core
grant machinery (`mesh.share`) can create cross-tenant entries.

**Catalogue and docs:**

- Each extension's `cli.js` is a `CliGroup` spec. Its RPC methods use the
  normal decorators. `just agent-catalogue` picks them up into the one
  `catalogue.json`. No separate list.
- `tests/os-cfg-os-tool-parity.test.js` covers them automatically.
- Its guide lives in its own `docs/` and is linked from the common topic
  `agent.mesh` (`project/docs/ai-agent/`, plus a `manifest.json` entry), per
  AGENTS.md.

Adding a feature means a new directory with a manifest, plus a registry line in
`mesh-extensions/index.json`. The core is untouched.

### 12.2 `mesh.policy`: editing the layered policy (Phase 1 core, Phase 3 UI)

The policy model, compiler, signing and atomic apply (§4.4) are **core**: they
are the enforcement layer and no extension may replace them. This extension is
the editing surface on top:

- **Portal:** roles, groups, tags and allow/block lists on the account and
  machine pages; "Edit raw rules" (YAML); preview with per-node diffs;
  version history and roll back.
- **Settings:** a read-only view of what can reach this computer, plus
  allow/block shortcuts for the computer's owner.
- **os-cfg and `os`** (one spec):

  | Command | Risk |
  |---|---|
  | `mesh policy show [--version N]` | read |
  | `mesh policy test` (§4.4.5) | read |
  | `mesh policy diff <a> <b>` | read |
  | `mesh policy allow\|block --from … --to … --service …` | admin, `remote-write`; creates a draft |
  | `mesh policy publish` | admin, `remote-write`; runs the policy's tests first |
  | `mesh policy rollback <version>` | admin, `remote-write` |

- Extensions contribute rules only through the `policy` point, which produces
  ordinary rules tagged with the extension id. Those rules are visible in
  `policy show` and explained by `policy test`.

### 12.3 `mesh.dns`: MagicDNS names (Phase 3)

- `<machine>.<member>.<domain>`, short names, and per-service names published
  through `services` (`smb.nas.alex`).
- Renames on the portal propagate in maps within PF7 time.

### 12.4 `mesh.ssh`: SSH with mesh identity, no keys to manage (Phase 3)

- The tenant gets an SSH user CA held by the portal (later: by Mesh Lock
  devices).
- Each machine's sshd trusts it through `TrustedUserCAKeys`, but only on
  `amesh0` (a `Match LocalAddress` block for the mesh addresses).
- A member's device asks for a 10-minute OpenSSH user certificate over its
  agent session. Principals = the OS users that member may use on the target,
  taken from the account's existing `remoteLogins` and assignment model.
- `ssh laptop.alex` then works with no key copying. Revoking a member or
  turning off a remote login stops new certificates at once. Existing sessions
  end at the certificate expiry or with "Disconnect".
- Host keys are published in the map (`ext.mesh.ssh.hostKeys`), and the client
  writes `known_hosts` for mesh names. That ends TOFU prompts.
- Needs Root1 action `org.appmage.mesh.ssh` to install the sshd drop-in.

### 12.5 Remote desktop over the mesh (core, Phase 3)

No longer an optional extension. Remote desktop inside an account uses the mesh
whenever it is up, direct or relayed. See §6.7.

### 12.6 `mesh.share`: share a machine or one service with another account (Phase 7)

- Owner-tenant admin (or the machine's owner) creates a grant:
  - target: a machine, or one `{proto, port}` service on it;
  - recipient: an account (by its admin's email or account id), optionally
    narrowed to members;
  - `notAfter` (required; at most 90 days, renewable);
  - optional label.
- The recipient's admin accepts. Both acceptances are signed into the grant
  record.
- **Maps:**
  - the shared machine appears in the named recipient nodes' maps, with
    `grantId` and ports;
  - those recipient nodes appear in the shared machine's map, marked foreign.
- **Firewall:**
  - shared machine: inbound from foreign entries only to the granted ports;
  - recipient side: inbound from the foreign machine dropped, so the share is
    one-way;
  - the shared machine never gets any other recipient node.
- Revoke or expire: removed from both sides' maps in the next push (PF13 time).
- Grants are audited on both tenants.

### 12.7 `mesh.routes`: exit node and subnet routes (Phase 7)

- Moves the two existing modes from the
  [firewall spec](firewall-and-supernet-routing-policy.md) from NetBird to the
  `routes` extension point:
  - "share local network with Supernet" (reach a home LAN);
  - "use this node as an Internet gateway".
- Same rules: both off by default, independent, admin only, Root1 does
  forwarding and NAT, overlap refused.
- Exit-node clients get a default route through `amesh0` with the exit peer's
  `AllowedIPs = 0.0.0.0/0, ::/0`. DNS goes through the exit node only if the
  client asks.

### 12.8 `mesh.machines`: Machines VMs across devices (Phase 7)

- A host advertises its Machines VM network (Incus bridge prefix) as a
  `routes` contribution. Only peers the ACL allows get it.
- VMs then get reachable addresses from any tenant machine, and Machines
  shows "reachable from your other computers".
- AppMageOS guests that are themselves enrolled use their own mesh identity
  instead.

### 12.9 Later extensions (Phase 3 and 7)

| Extension | Summary |
|---|---|
| `mesh.wol` | Wake-on-LAN through an awake peer on the same LAN. Uses `messages` to ask that peer to send the magic packet. Needs a Root1 action on the sender for raw broadcast. |
| `mesh.filedrop` | Send files between own devices. Offer through `messages`, transfer over HTTP on a per-transfer port opened through `policy`, accepted by the receiving user in a notification. |
| `mesh.clipboard` | Opt-in, own devices only, text first. Through `messages`, with the user's confirmation per paste on the receiving side by default. |
| `mesh.discovery` (Phase 3) | Services published by a node (`services` point: SMB, SSH, HTTP apps, Machines VMs, printers) appear in OmniSearch through a provider with `static ownThings = true` and `ref: {kind: "mesh-service", app: "org.appmage.Settings", id}`. That feeds launcher search, the Assistant's `find` and `[Named here]`. |
| `mesh.peer-relay` | An always-on tenant machine with a reachable port relays for its own tenant only. Cuts relay cost and latency (Tailscale peer relays [S5]). |
| `mesh.lock` | Mesh Lock (§11.2 T3). |

### 12.10 `mesh.topology`: health and topology view in Settings (Phase 3)

- A Settings › Supernet section that draws this computer and its peers.
- Edges are coloured by path (direct, relayed, peer relay) and labelled with
  RTT. Each peer shows last handshake, bytes and the reason when unreachable
  (offline, revoked, posture, hard NAT both sides).
- "Test connection" runs a disco ping and an ICMP ping, and reports.

### 12.11 Phase placement summary

| Phase | Extensions |
|---|---|
| 1–2 (core) | Layered policy core and `policy test`; status, peers, ping in os-cfg; Settings status |
| 3 | `mesh.policy` UI, `mesh.dns`, `mesh.discovery`, `mesh.ssh`, `mesh.topology`; remote desktop over the mesh (core, §6.7) |
| 5 | `mesh.lock`, posture rules beyond quarantine |
| 6 | `links` (public links, §14) |
| 7 | `mesh.routes`, `mesh.machines`, `mesh.share`, `mesh.peer-relay`, `mesh.wol`, `mesh.filedrop`, `mesh.clipboard` |

Routes are not needed for the NetBird cutover: no real users depend on them
(2026-12-12).

### 12.12 os-cfg and Assistant coverage

- One `CliGroup` spec: `namespace: "mesh"` in
  `system-ui-server/src/server/ai/commands/cli/mesh.js`, plus one spec per
  extension.
- Core commands:

  | Command | Risk |
  |---|---|
  | `status` | read |
  | `peers` | read |
  | `ping <peer>` | read |
  | `path <peer>` | read |
  | `enable` / `disable` | admin |
  | `rotate-key` | admin |
  | `revoke <machine>` | admin, `remote-write` |
  | `audit` | read, admin |

- Each command lands with its in-process tool equivalent in the same change.
  The strict parity test covers them.
- There are no `supernet` aliases: the group is `mesh`, and the old NetBird
  status paths are removed (no backward compatibility).

## 13. Server scaling, availability and convergence

### 13.1 Server components on the NATS model

Every server component follows the pattern `OSPortalAgentManager` already uses
([agent connection protocol](../design/subsystems/core/supernet/agent-connection-protocol.md),
"NATS Integration"):

- stateless replicas;
- presence and routing in NATS;
- durable state only in MongoDB and NATS JetStream/KV.

**Bulk data (relayed packets, TURN media, link traffic) never travels over
NATS.** NATS carries control messages and lookups only.

| Component | Min replicas | State held | Coordination | Scales by | One replica lost |
|---|---|---|---|---|---|
| `OSPortalAgentManager` + **mesh coordinator module** (existing service) | 2 per region | Open WSS sockets only | `agent.presence.<machineId>`, `agent.<machineId>.cmd`. Coordinator work: JetStream durable consumer (queue group) on `mesh.tenant.*.changed`; a per-tenant lease in KV `mesh_leases` (compare-and-set, TTL 10 s) so one replica builds a tenant at a time; changes within 200 ms coalesced | WSS count (plan ~5k per replica) | Its machines reconnect to another replica with jittered backoff (≤ 60 s p95). A build in progress: the lease expires, the message is redelivered (AckWait 30 s), another replica builds. A revoke does not wait for that: the replica that runs it also builds and delivers the affected tenants' maps at once (PF13). Builds are idempotent: maps derive from DB state, each node's `seq` is an atomic MongoDB `$inc`, and a node that applied a map identical to the new one gets nothing (a duplicate build is a no-op). Tunnels unaffected |
| `appmage-signer` | 2 | Signing keys in memory (from the secret store) | NATS services `mesh.sign` and `edge.token`, queue group; re-checks I1 and trial rules from its own MongoDB read | Signatures/s (trivial: 10k maps ≈ 1 s CPU) | Requests go to the other replica |
| `appmage-edge` (relay, STUN/TURN, links) | 2 per region | Live relay streams, TURN allocations, connector tunnels | Registers in KV `edges` (`{region, addrs, modules, load, version}`, heartbeat 5 s, TTL 15 s). KV `mesh_home` (node key → edge), `link_routes` (hostname → link + controls) and `link_conns` (link → edges holding its connector). Relay frames and link streams for something homed on another edge go edge-to-edge over mTLS | Bytes and connections, all modules together (§6.4) | Relay: nodes move to their second edge ≤ 3 s. TURN: browsers re-run ICE (≤ 5 s glitch); the session survives through the worker's ICE restart. Links: connectors hold two edges, and DNS health checks drop the node ≤ 30 s |
| MageLink portal web (existing) | 2 | None | Existing | Web load | Existing |

**Adding capacity** means starting another `appmage-edge` node with the shared
config. It registers itself in KV and appears in maps, TURN server lists and
links DNS. No other change.

**Data stores.** Both are single containers today (`mongo:8.0`,
`nats:2-alpine -js`), so both are single points of
failure. The target:

- **MongoDB:** a 3-member replica set. `majority` write concern for nodes,
  policies, grants, revocations and links.
- **NATS:** a 3-node cluster with JetStream replication R3 for streams and KV.
  Further regions join as a supercluster through gateways.
- **Secrets:** signer keys, TURN secrets and the link wildcard certificate keys
  live in the portal secret store. Signer keys are loaded only by
  `appmage-signer`, the rest only by edges. Never in MongoDB or NATS.

**Region placement.**

- Start with the control plane (MongoDB primary, agent managers, signer,
  portal) in the production server's region.
- Put edges in two regions (Q2). They are latency-sensitive and work without
  MongoDB.
- A node's map lists edges ordered by the region of its agent connection (a
  coarse lookup at connect time, not stored). meshd measures RTT to each edge
  every 10 minutes and homes on the lowest.
- Link connectors and TURN server lists use the same ordering.

### 13.2 Failure matrix

| Lost | Mesh traffic | Control (enrol, policy, revoke) | Links | Recovery target |
|---|---|---|---|---|
| One replica of any stateless component | None | None (retried) | None | Automatic, ≤ 60 s |
| MongoDB primary | None | Writes pause until election | Serving continues (KV cache) | Election ≤ 15 s |
| All MongoDB | None | Paused; reads fail | Serving continues from cache (§14.3) | Restore |
| One NATS node | None | None | None | Automatic |
| All NATS | None | Paused | Edges serve from cache for ≤ 1 h, then refuse new links. Takedowns can't propagate, so ≤ 1 h is the cap | Restore |
| One `appmage-edge` node | Relayed pairs move ≤ 3 s; browser TURN sessions ICE-restart ≤ 5 s | None | Connectors fail over; DNS drops the node | ≤ 30 s |
| All edges in a region | Relayed pairs and TURN use the other region (more latency) | None | Served from the other region | Automatic |
| The production server entirely | None for direct pairs; relayed pairs fine if relays are off the production server (Q2) | Paused (§13.4) | Down if edges are on the production server | Restore |

### 13.3 Convergence

- **Map pushes.** After a change, the coordinator publishes each affected
  node's map through `agent.<machineId>.cmd`. Nodes ack `{seq, policyVersion}`.
  The coordinator records acks per tenant (§4.4.3) and re-pushes to nodes that
  haven't acked within 30 s while they are online.
- **Reconnect.** `hello` carries `lastSeq`. A node behind gets its latest map
  at once.
- **Revocations** are published before any other change in the same batch.
- **Target:** online nodes converge to a new policy version in ≤ 10 s p95
  (PF13 covers revocation).

### 13.4 When the control plane is unreachable (last-known-good)

- **Existing paths keep working.** WireGuard needs no control plane. Disco
  keeps working peer-to-peer and through relays, which don't depend on the
  portal, so roaming peers find each other again.
- **The LKG never expires as a whole.** A machine is never cut off from its own
  devices because the portal is down. Individual peer entries stop being
  configured only when their `keyNotAfter` passes. Keys live 90 days and rotate
  at 60, so the portal can be down for 30 days before any key ages out.
- **Map `notAfter` (7 days)** changes only two things:
  - once it passes, meshd asks for a fresh map as its first action whenever the
    agent channel is back;
  - status shows `degraded`.
- **Waiting until the control plane returns:**
  - new enrolments, policy changes and new grants;
  - revocations, except gossip (§11.3);
  - relay-token renewal (tokens last 1 h; relays accept an expired token for
    2 h from a node whose stream already exists, so a relayed path survives
    the portal being down for 2 h plus what was left of its token; direct
    paths don't depend on it, the LKG keeps them up). A node that roams in
    that window opens its stream again with the same expired token, on the
    edge that carried it (that edge only; P2 slice 4).
- **Settings message:** "Supernet can't reach AppMage. Your machines stay
  connected; new devices and changes wait."

### 13.5 Load and failure test plan (10k+ machines)

**Tools** (built in the shell-builder container, kept in the repo):

- **`mesh-sim`** (Rust): runs N simulated machines in a few processes. Each one
  speaks the real agent WSS and mesh frames, has real keys, verifies
  signatures, applies maps to an in-memory "kernel", acks, sends heartbeats
  and simulates roaming. No real WireGuard.
- **Edge load generator:** N synthetic nodes in pairs pushing relay frames over UDP and TCP/443, plus TURN clients (allocate + channel data).
- **Link load:** an open-source HTTP load tool (`oha` or `k6`) against
  synthetic links backed by `mesh-sim` connectors serving fixed payloads.
- **Chaos:** stop and kill containers, `tc netem` loss and latency, iptables
  partitions.

**Environment.** A staging stack shaped like production:

- 3 MongoDB, 3 NATS;
- 2+ of each replica;
- 2 or more `appmage-edge` nodes.

Never the production deployment. Its hosting is Q14. Any paid cloud run gets a cost
estimate first.

**Scenarios and pass criteria:**

| # | Scenario | Pass |
|---|---|---|
| L1 | 10k machines, 2,000 tenants (sizes 1–25), connect over 5 min | All enrolled and converged. Coordinator p95 build+sign ≤ 50 ms per tenant. No errors |
| L2 | Steady state, 1 h, with 1% of nodes roaming per minute and 10 policy publishes per minute | p95 convergence ≤ 10 s. NATS and MongoDB CPU < 50% |
| L3 | Reconnect storm: kill all AgentManager replicas, restart | 10k reconnected ≤ 5 min. No duplicate `seq`. No map rolled back |
| L4 | 50k machines (headroom ×5) | L1 criteria with replicas added. Report the replica count needed |
| F1 | Kill a coordinator mid-build, repeatedly | No lost or duplicated changes. All tenants converge |
| F2 | MongoDB primary step-down during publishes | Writes resume ≤ 15 s. No partial policy version visible |
| F3 | Kill one NATS node, then a second | One lost: no impact. Two lost: control pauses, data plane unaffected (sim pairs keep pinging) |
| F4 | Kill an edge carrying 1 Gbit/s of relayed pairs and 50 TURN sessions | Pairs back on the second edge ≤ 3 s; TURN sessions recover by ICE restart ≤ 5 s |
| F5 | Kill an edge under 2k req/s of link load | Error rate < 1% during failover, 0 after 30 s |
| F6 | Partition the control-plane region from the edges | Data plane and link serving continue. Control resumes after heal with no divergence |
| F7 | Revoke 100 nodes during L2 load | All peers drop them ≤ 10 s p95 (PF13) |
| F8 | Takedown of a link during F5 | Link refused on every edge ≤ 5 s |

Results are written to `.runtime/mesh-load/<date>/` and summarised in the phase
report.

## 14. Public links ("funnel")

### 14.1 What it is

A person publishes something on one of their devices at a public HTTPS URL:

- a local port (a web app they're building);
- a folder (read-only file listing and download);
- later, an app's own share.

Example: "share this folder for 1 hour" → `https://clip-alex.<links-zone>`.

This is the same idea as Tailscale Funnel or a Cloudflare tunnel [S17]. It is
built as the `links` extension (§12.1) with its own server tier.

### 14.2 Hostnames and certificates

- **Scheme:** `https://<name>-<handle>.<links-zone>`.
  - `<name>`: `[a-z0-9]{1,24}`, chosen or generated.
  - `<handle>`: the member's unique service-wide handle.
  - Always **one label** under the zone, so one wildcard certificate
    `*.<links-zone>` covers every link. Wildcards cover one level only. This
    is the same limit our Cloudflare zone has (memory note: one level only).
- **A separate registrable domain, not a subdomain of `appmage.online`**, for
  three reasons:
  1. **Cookie and origin isolation.** A page under `appmage.online` can set
     cookies for `.appmage.online`, which would let a user's link interfere
     with portal sessions. The links zone is also submitted to the
     **Public Suffix List** [S18], so browsers treat every
     `<name>-<handle>.<links-zone>` as its own site, and links can't read or
     set each other's cookies.
  2. **Reputation isolation.** If phishing filters flag the links zone, the
     portal and docs domain stay clean.
  3. **TLS.** Our edges terminate TLS with their own wildcard certificate from
     Let's Encrypt (ACME DNS-01 [S19]), renewed every 60 days by one
     elected edge (KV lease) and shared through the secret store.
- **DNS:** the links zone is DNS-only (not proxied), with `*` A/AAAA records
  pointing at the healthy edges of each region (geo or health-checked
  records; Q15 on DDoS fronting). Cloudflare tunnels can't serve this, because
  the edges must see TLS (for SNI routing and passthrough mode).
- **Abuse filters on names:** names are checked against a block list of brand
  and credential words (`login`, `verify`, bank and big-brand names) and a
  homoglyph check, to make phishing harder.

### 14.3 Architecture: edge tier plus a reverse tunnel

```
 visitor ──HTTPS──► appmage-edge, links module (any region, N nodes)
                      │ TLS termination (edge mode) or SNI peek (private mode)
                      │ host → link lookup (KV cache, watched)
                      │ access controls, limits, interstitial
                      │ if the connector is on another edge: mTLS hop to that edge
                      ▼
                    connector tunnel (HTTP/2 over TLS 443, outbound from the device)
                      ▼
 device: appmage-meshd --role links ──► 127.0.0.1:<port>  or  the user's folder server socket
```

**The edge is not a mesh peer.** It never holds tenant WireGuard keys, so I1
(§4.2) is untouched. Traffic reaches the device through a **reverse tunnel**
the device opens itself:

- The links process of `appmage-meshd` (user `appmage-link`, no capabilities,
  §7.1) keeps outbound HTTP/2-over-TLS connections to **two** `appmage-edge`
  nodes in its region, on the same 443 the mesh relay uses. These
  connections are the same kind of thing as a Cloudflare tunnel.
- It authenticates with an **edge token** (scope `link-connector`) from
  `appmage-signer`, delivered over the agent channel. The token is bound to `machineId` and the device's live
  link IDs, lasts 1 hour and is renewed.
- Each visitor request becomes one HTTP/2 stream down the tunnel. WebSockets
  and server-sent events are supported as streams.
- It needs no open ports, works behind any NAT, and doesn't need the mesh to
  be enabled.

The edge looks up `host` in its watched KV cache:

1. Is the link live and not expired or taken down?
2. Check the access controls (§14.5).
3. Forward to a local connector, or over mTLS to the edge that holds one.

Edges keep serving from cache if NATS is down, for ≤ 1 h (§13.2).

**Two TLS modes:**

| Mode | TLS terminates at | Edge can enforce | Default |
|---|---|---|---|
| **Edge** | The edge (wildcard certificate) | Everything in §14.5–§14.6: password, account-only, interstitial, HTTP rate limits, scanning | Yes |
| **Private** | The device. The edge routes by SNI without decrypting, like Funnel [S17]. The device gets a certificate for its one hostname through ACME DNS-01, done by the portal; the private key stays on the device | Public or IP allow-list only, plus connection and byte limits | Opt-in, Phase 6b |

### 14.4 What can be shared, and local safety

- **Port share.** The connector forwards only to `127.0.0.1` / `::1` on the
  chosen port. It never forwards to other LAN hosts: that would need the
  `mesh.routes` permission and an admin. Root1 checks that the listening
  socket on that port is owned by the requesting user's UID (from
  `/proc/net/tcp*` inode ownership). Otherwise the request is refused, unless
  an admin approves. That stops one local user publishing another user's
  service.
- **Folder share.** Served by the **user's own session** (system-ui-server)
  as a read-only static listing on a per-link Unix socket,
  `/run/user/<uid>/appmage-links/<linkId>.sock`. The connector forwards to that
  socket, so files are read with the user's own permissions and the connector
  never reads files.
  - Symlinks out of the folder are refused.
  - Hidden files are excluded unless chosen.
  - Optional "download only, no listing".
- Links stop when the device sleeps or goes offline. The edge shows a plain
  "This link's device is offline" page.

### 14.5 Per-link access controls

Set at creation and editable later, on the device, in the portal or by command:

| Control | Behaviour |
|---|---|
| **Public** | Anyone with the URL. The interstitial applies (§14.6) |
| **Password** | An edge-hosted page. The password is stored as argon2id at the portal and checked at the edge. Success sets a cookie scoped to that one hostname, lasting 12 h. 5 tries per minute per IP |
| **Account only** | The visitor signs in with AppMage (portal OAuth). Allowed: members of the link owner's account, or a list of emails |
| **Expiry** | Required. Default 24 h in the UI and 1 h through the Assistant. Max per plan (Q16). "No expiry" needs the account admin. On expiry the edge refuses and the connector closes |
| **IP allow-list** | CIDRs. Checked at the edge on the TCP source (works in both TLS modes) |
| **Single use / download count** | Optional for folder shares: the link closes after N downloads |

### 14.6 Limits and abuse

**Interstitial.** Public links show a one-time page per browser: "This page is
shared by *handle* with AppMage. Don't enter passwords for other sites here.
Report it." After *continue*, a cookie skips it for 7 days for that hostname.
Whether verified accounts may skip it entirely is Q17.

**Default limits** (operator-configurable; numbers are Q16):

| Limit | Default |
|---|---|
| Rate per link | 50 req/s, burst 200 |
| Concurrent connections per link | 100 |
| Request body | 100 MB |
| Active links per account | 10 |
| Link egress per account per month | A byte quota. When it is hit, links pause with a clear message |
| Bandwidth per link | Capped so one link can't fill an edge |

**Scanning:**

- Every new public link's landing page is fetched once by an edge-side
  checker. Login forms on new links, together with brand words, flag the link
  for review.
- Planned, not in 0.4: folder-share files ≤ 100 MB are scanned with ClamAV
  (open source) on first download, results are cached by content hash, and a
  malware hit blocks that file and flags the link.

**Reports and takedown:**

- A "Report" link on the interstitial and the offline/error pages, plus
  `abuse@` on the links zone's website, both create an operator case in
  the operators' console.
- Takedown is one KV write: refused on every edge ≤ 5 s (F8), and the
  connector is told to close.
- Three reports on one link before review auto-pause it.
- Repeated confirmed abuse disables the `links` feature for that account.
- An emergency kill switch turns off all public links service-wide (an
  operator KV flag).

### 14.7 Audit and privacy

- **Lifecycle events** in `ospLinkEvents`: created, changed, expired, revoked,
  taken down, quota hit, scan flag. Each has
  `{ts, tenantId, actor, machineId, linkId, event}`. Kept 1 year.
- **Access statistics** per link per hour: requests, bytes, status classes,
  coarse country. Visible to the link owner and account admin.
- **Visitor IP addresses** are kept only in the edge abuse log, for 7 days,
  for abuse handling, and then deleted. They are never shown to link owners
  and never stored with the stats. Request paths are not logged.

### 14.8 OS integration and privilege

- The connector is `appmage-meshd-links.service` (§7.1): same package as
  meshd, its own unprivileged process, started only while a link is live.
- Creating a link is a **user action**, not an admin action: a person shares
  their own port or folder. It needs:
  - the account to have `links` enabled (the admin can turn it off for the
    account);
  - the machine to be joined;
  - for a port share, Root1's ownership check (§14.4).
- **Settings › Sharing › Public links** lists live links with URL, access,
  expiry, visits and stop. A persistent panel indicator shows while any public
  link is live ("Sharing 2 links").
- Trial machines can't create links. The Trials tenant has `links` off by
  tenant kind, and the token service refuses it (same pattern as §9).

### 14.9 Cost at scale

All link bytes cross our edges (unlike mesh direct paths):

| Assumption at 10k installs | Low | Mid | High |
|---|---|---|---|
| Accounts with ≥ 1 link per month | 5% | 10% | 20% |
| Egress per active account per month | 1 GB | 5 GB | 50 GB |
| **Edge egress per month** | **0.5 TB** | **5 TB** | **100 TB** |

- Low and mid fit within the included traffic of flat-traffic hosts in two
  regions.
- High is driven by a few heavy users (video files, large folders). That is why
  the per-account quota exists.
- Edge CPU is TLS plus copying: one 2 vCPU edge serves ~1–2 Gbit/s, so traffic
  volume, not compute, sets the cost.
- Measure in Phase 6 and set quotas from data (Q16).

### 14.10 os-cfg and Assistant coverage

One `CliGroup` spec, `namespace: "link"`, shared by os-cfg and the `os` tool
(parity test):

| Command | Risk |
|---|---|
| `link share-port <port> [--name] [--for 1h] [--access public\|password\|account\|ip:<cidr>,…] [--private-tls]` | **external** |
| `link share-folder <path> [--name] [--for 1h] [--access …] [--no-listing] [--max-downloads N]` | **external** |
| `link list` | read |
| `link show <id>` (URL, access, expiry, stats) | read |
| `link extend <id> --for 2h` | external |
| `link set-access <id> …` | external |
| `link stop <id>` | local-write |

- "Share this folder for 1 hour" becomes
  `os link share-folder <path> --for 1h --access public`.
- `external` risk always goes through the Assistant's approval router. The card
  shows what is published, to whom, and until when.
- When the person doesn't say, the Assistant defaults to 1 h expiry and
  `password` access. It returns the URL and the password, which is generated
  and shown once.

## 15. Phases

The work is split into phases. Each phase has numbered acceptance criteria
(`P<phase>-AC<n>`), which the maintainers track with the implementation; each
phase ends with an acceptance run on test VMs and real hardware, updates to
this spec, the agent topic and the user guide, and an independent review.

| Phase | Scope |
|---|---|
| P0 | Spike and baseline: performance baseline of the previous VPN (PF2–PF7, PF11), shared-port disco prototype, ICE and TURN crate decisions. |
| P1 | Core: coordinator module, signer, layered policy, kernel WireGuard data plane, direct paths. |
| P2 | `appmage-edge` (relay, STUN, TURN), NAT traversal, start-relayed-then-direct, roaming, last-known-good when the portal is down, the scaled control plane. |
| P3 | Extension framework, remote desktop over the mesh, first-wave features (`mesh.dns`, `mesh.ssh`). |
| P4 | Cutover: the previous VPN and coturn removed from code, units, docs and guides. |
| P5 | Hardening and the security and 10k-scale gate (§11.8, §13.5). |
| P6 | Public links on the edge (§14), with a private-TLS variant. |
| P7 | Later features: `mesh.routes`, `mesh.share`, `mesh.machines` and the rest of §12. |

`mesh.routes` and public links are pulled forward before the cutover, so that
removing the previous VPN regresses nothing: it offered exit nodes and the OS
supports them. Clients for other operating systems (phones, Windows, macOS)
are out of scope.

## 16. Open questions

**Decisions, 2026-12-14.** Q1 and Q15 keep their earlier answers.
Q2 and Q7 were answered directly. Every other question takes the spec's
proposed answer, marked "approved (proposal) 2026-12-14". Where the spec
had no single proposal, the answer below is the one this document leans to.

| Q | Decision |
|---|---|
| Q1 | Decided 2026-12-13 (unchanged): `<machine>.<member>.mesh.appmage.online`, on-machine resolver only. |
| Q2 | **Decided 2026-12-14:** development uses a local relay stack. Production starts with `appmage-edge` on the portal's own server (ARM64), for every module. Everything stays designed for N edges. |
| Q3 | Approved (proposal) 2026-12-14: 90-day keys, rotation at 60 days. |
| Q4 | Approved (proposal) 2026-12-14: Mesh Lock opt-in per account. |
| Q5 | Approved (proposal) 2026-12-14: `mesh.share` after 0.3 (Phase 7). |
| Q6 | Approved (proposal) 2026-12-14: other-OS clients are a wishlist item, out of scope; the boringtun path stays a door left open. |
| Q7 | **Decided 2026-12-14:** cut over now, without waiting for Phase 3; clean switch (Phase 4). |
| Q8 | Approved (proposal) 2026-12-14: members don't reach each other's machines by default; *My devices* is always on. |
| Q9 | Approved (proposal) 2026-12-14: no quotas until measured (P2-AC9); per-pair rate limits only as abuse guards. |
| Q10 | Approved (proposal) 2026-12-14: mesh on by default after join, with the admin toggle. |
| Q11 | Approved (proposal) 2026-12-14: LAN access to the listen port from RFC 1918/ULA sources only. |
| Q12 | Approved (proposal) 2026-12-14: separate signer replicas with a sealed key on the control-plane hosts. |
| Q13 | Approved (proposal) 2026-12-14: the internal review gate (P5-AC7) for 0.3; no "audited" claim without an external audit. |
| Q14 | Approved (proposal) 2026-12-14: staging on a remote test VM first, before any cloud run. |
| Q15 | Decided 2026-12-13 (unchanged): `*.links.appmage.online` for now, separate domain soon. |
| Q16 | Approved (proposal) 2026-12-14: the §14.6 default limits; quotas set from Phase 6 data. |
| Q17 | Approved (proposal) 2026-12-14: interstitial always on for public links. |
| Q18 | Approved (proposal) 2026-12-14: all-in-one edge until traffic says otherwise. |
| Q19 | Decided 2026-12-14 (replaces the earlier proposal): no coturn fallback. Edge TURN everywhere; a failing matrix cell is fixed in the edge (P4-TURN). |
| Q20 | Decided 2026-12-14: P2 close-out → parity features → P4 cutover → P3 → P5 → P6 → P7. |
| Q21 | **Pending.** F4 TURN stall: option A (the viewer replaces the peer connection after about 2 s of stall) was not answered. Not implemented in the cutover push. |

The original questions follow for the record.

1. **Q1. Mesh DNS domain** *(2026-12-13: a subdomain for now, changeable later; proposed `<machine>.<member>.mesh.appmage.online`, resolved only by the on-machine resolver and never published in public DNS)*: `appmage.internal` (`.internal` is reserved for
   private use) or a subzone of a domain we own? Is `<machine>.<member>` the
   naming you want?
2. **Q2. Relay and edge hosting:**
   - Can the production server expose 443/TCP on a second, non-proxied IP or hostname, plus one
     UDP port?
   - Or do we add small flat-traffic hosts in two regions for relays and link
     edges? That would also take them off the production server, so a production server outage doesn't
     stop relayed pairs or links.
3. **Q3. Key lifetime:** 90 days with rotation at 60 gives 30 days of
   portal-outage headroom (§13.4). Is that the right balance against how long
   a stolen key stays useful without revocation?
4. **Q4. Mesh Lock:** opt-in per account (proposed), or on by default for Pro?
5. **Q5. Cross-account sharing (`mesh.share`):** before 0.3 or after?
6. **Q6. Non-AppMageOS clients** (phone, Windows, macOS): planned? This decides
   when the boringtun path and a mobile control transport matter.
7. **Q7. Cutover timing:** cut over our dev machines as soon as Phase 2 passes,
   or wait for Phase 3 (DNS, SSH)?
8. **Q8. Default policy for new accounts:** the proposal doesn't let members
   reach each other's machines by default (§4.4.2). Is that what you want, or
   should *Family* be the default for small accounts?
9. **Q9. Relay quotas:** per-account monthly relay byte quota and per-pair rate
   limits, or none until we measure (P2-AC9)?
10. **Q10. Mesh on by default after join?** Proposed: yes, with the admin
    toggle to turn it off per computer.
11. **Q11. LAN access to the WireGuard listen port:** allow from RFC 1918/ULA
    sources so LAN peers connect directly (proposed), or closed?
12. **Q12. Signer isolation:** separate replicas with a sealed key on the
    control-plane hosts (proposed), or a separate small host?
13. **Q13. External audit:** commission one before saying "audited" publicly,
    or rely on the internal review gate (P5-AC7) for 0.3?
14. **Q14. Staging for load tests:** where should the 10k-machine staging stack
    run (the test VM, a temporary cloud set deleted after each run, or a dedicated
    host)? Cloud runs get a cost estimate first.
15. **Q15. Links domain and DDoS.** *Decided 2026-12-13: use a
    subdomain of appmage.online for now and move to a separate registrable
    domain (for example `appmage.link`) soon.* Interim scheme:
    `<name>-<handle>.links.appmage.online`, served from DNS-only records,
    with the edge terminating TLS using its own Let's Encrypt wildcard for
    `*.links.appmage.online` (DNS-01). Cloudflare's one-level Universal SSL
    limit therefore does not apply. Until the move, two conditions apply.
    First, portal and app session cookies stay host-only (no `Domain`
    attribute; verified in the framework 2026-12-13) and move to the
    `__Host-` prefix, so a user page can neither read them nor plant
    look-alike cookies for `.appmage.online`. Second, the hostname scheme sits
    behind one config value, so the move is a config change plus redirects.
    Original question: which registrable domain for links? Should
    the links zone sit behind a DDoS-absorbing proxy? That would rule out
    private TLS mode, or force a passthrough product.
16. **Q16. Link limits:** max expiry per plan, active links per account, and
    the monthly egress quota.
17. **Q17. Interstitial:** always on for public links, or skippable for
    verified accounts?
18. **Q18. Links on separate IPs?** Run the links module on its own edge IPs
    (split mode, same package), so a DDoS on a public link can't touch mesh
    relays and TURN? Or all-in-one until traffic says otherwise (proposed)?
19. **Q19. If no Rust TURN candidate passes the browser matrix:** keep coturn as
    a fallback behind the same token service, or delay retiring it? *Answered (2026-12-14): no coturn fallback; fix the edge.*
20. **Q20. Priority order:** with the mesh now ahead of chat and fleets, is the
    order P0 → P1 → P2 → P4 (cutover) → P3 → P5 → P6 → P7 right?

## 17. Sources

- [S1] NetBird, "NetBird AGPL announcement" (4 Aug 2025): https://netbird.io/knowledge-hub/netbird-agpl-announcement
- [S2] NetBird docs, "Enterprise commercial license" (self-hosted = single account; no multi-tenancy; MSP portal Cloud-only): https://docs.netbird.io/selfhosted/enterprise
- [S3] NetBird docs, "Self-hosted vs. Cloud-hosted NetBird": https://docs.netbird.io/about-netbird/self-hosted-vs-cloud
- [S4] Tailscale docs, "Connection types" (DERP, disco, peer relays; >90% direct): https://tailscale.com/kb/1257/connection-types and https://tailscale.com/blog/nat-traversal-improvements-pt-1
- [S5] Tailscale, "Peer relays" (Oct 2025): https://tailscale.com/blog/peer-relays-beta
- [S6] Cloudflare boringtun repository: https://github.com/cloudflare/boringtun
- [S7] Headscale README (scope: single tailnet, personal or small organisation; BSD-3): https://github.com/juanfont/headscale
- [S8] Nebula (MIT): https://nebula.defined.net/ ; innernet README (MIT, unaudited, experimental): https://github.com/tonarino/innernet
- [S9] wgctrl-go (MIT): https://github.com/WireGuard/wgctrl-go
- [S10] Tailscale, "More throughput" / "Throughput improvements" (wireguard-go GSO/GRO): https://tailscale.com/blog/more-throughput ; LPC 2024 WireGuard performance talk: https://lpc.events/event/18/contributions/1968/
- [S11] Netmaker, "Why we switched to Apache-2.0": https://netmaker.io/resources/netmaker-goes-open-source-why-we-switched-to-apache-2-0 ; Netmaker 1.7 multi-tenancy (EE/MSP only): https://www.netmaker.io/resources/the-massive-upgrades-in-netmaker-1-7-better-connectivity-multi-tenancy-mdm-and-edr-integration
- [S12] Firezone repository (Apache-2.0 outside `elixir/`): https://github.com/firezone/firezone ; Firezone, "sans-IO": https://www.firezone.dev/blog/sans-io
- [S13] str0m (MIT OR Apache-2.0) and its extracted ICE crate: https://docs.rs/crate/str0m/latest , https://docs.rs/crate/is
- [S14] J. Donenfeld, "WireGuard: Next Generation Kernel Network Tunnel" (NDSS 2017), cryptokey routing and handshake: https://www.wireguard.com/papers/wireguard.pdf
- [S15] NetBird docs, "Understanding NAT and connectivity" (relay WS + QUIC, replaced coturn from v0.29): https://docs.netbird.io/about-netbird/understanding-nat-and-connectivity ; NetBird commit "Wg ebpf proxy (#911)"
- [S16] NetBird `sharedsock` package (raw socket + BPF STUN filter sharing the WireGuard port): https://pkg.go.dev/github.com/netbirdio/netbird/sharedsock
- [S17] Tailscale docs, "Tailscale Funnel" (relay reads SNI, TLS terminated on the device, ports 443/8443/10000): https://tailscale.com/kb/1223/funnel ; "Introducing Tailscale Funnel" (2022): https://tailscale.com/blog/introducing-tailscale-funnel/
- [S18] Public Suffix List: https://publicsuffix.org/
- [S19] Let's Encrypt, "Challenge types" (wildcard certificates need DNS-01): https://letsencrypt.org/docs/challenge-types/
- [S20] webrtc-rs `turn` crate (pure Rust TURN, server module): https://docs.rs/crate/turn/latest
- [S21] turn-rs / `turn-server` crate (pure Rust TURN server; MIT in 4.x, verify per version): https://docs.rs/crate/turn-server/latest
- [S22] Firezone relay server README (STUN binding, TURN allocate/refresh/channel bind/channel data; no DATA-indication relaying): https://github.com/firezone/firezone/tree/main/rust/relay
