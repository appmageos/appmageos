---
title: What is Supernet?
description: "The mesh: an end-to-end encrypted WireGuard network between the computers of one account."
guide: user
version: 0.3.0
last_updated: 2026-12-14
maturity: preview
---

# What is Supernet?

Supernet is the **mesh**: a private, end-to-end encrypted WireGuard network
between the computers of one AppMage Account. AppMage runs it with its own
mesh service (`appmage-meshd` on each computer, a coordinator in the portal).

## How it works

1. A computer joins the mesh when it joins the account. There are no codes or
   keys to copy.
2. The computer makes its own keys. The private key never leaves it.
3. The portal gives it a private address and a name, and sends each computer
   the signed list of the account's *other* computers. Computers of other
   accounts are never on that list, so they cannot even start a connection.
4. Two computers try to reach each other directly, even through home routers.
   When a network blocks that, traffic goes through an AppMage relay, still
   encrypted end to end; they switch back to direct by themselves.
5. If the portal is unreachable, computers keep their last list and rules.
   Existing connections keep working.

Remote desktop does not need the mesh; it has its own encrypted path through
the portal.

The full design is in the
[mesh network specification](../../architecture/specs/appmage-mesh-network.md).
