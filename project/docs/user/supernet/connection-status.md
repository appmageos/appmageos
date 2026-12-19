---
title: Connection Status & Peers
description: Checking this computer's mesh state, its peers and how each is reached.
guide: user
version: 0.3.0
last_updated: 2026-12-14
maturity: preview
---

# Connection Status & Peers

**Settings → Mesh** shows this computer's mesh state (connected, degraded,
off, revoked or error), its mesh name and addresses, and every peer with its
online state and path: **direct**, or **relayed** through an AppMage relay.

Quick Settings shows the same state in the AppMage Account tile and lists the
account's devices with direct or relayed next to each one that is online.

The same reads are available from a terminal and to the Assistant:
`os-cfg mesh status`, `os-cfg mesh peers`, `os-cfg mesh path <peer>` and
`os-cfg mesh ping <peer>`.
