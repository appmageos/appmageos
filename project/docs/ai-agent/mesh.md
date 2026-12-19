---
title: The AppMage Mesh
description: The private network between this account's computers, what the mesh commands read, and who turns it on or off.
guide: developer
version: 0.3.0
last_updated: 2026-12-14
maturity: preview
topic_id: agent.mesh
token_budget: 600
---

# The AppMage mesh

The mesh (called Supernet in some places) is the private, end-to-end encrypted
WireGuard network between the computers of this AppMage Account. A computer
joins it when it joins the account; there are no keys to hand out. Computers of
other accounts are never in this computer's peer list.

The `mesh` commands (the same in `os` and `os-cfg`) only read: this computer's
mesh state, its peers, how traffic reaches one (direct or relayed), a ping over
the mesh, and whether a policy lets one machine reach another on a port
(`policy test`, with `--live` for what both sides applied). Inputs:
`caps mesh` or `os-cfg mesh -h`.

Rules:

- Turning the mesh on or off and leaving it are administrator actions in
  Settings, behind the Settings unlock. Tell the person to do it there; there
  is no agent command for it.
- `MESH_OFF` means the mesh daemon is not running here, not a fault.
  `degraded` means it runs on its last rules (portal unreachable) or every path
  is relayed. `revoked` means the account took this computer off the mesh: an
  admin disconnected it, its person was removed, or it was reported lost.
  Only an admin can let a disconnected computer back, in the portal; a lost
  computer never comes back.
- Remote desktop does not use the mesh; a mesh problem is not a remote-desktop
  problem.

People: `docs show guide:user/supernet/index` (and `guide:user/supernet/troubleshooting`).
