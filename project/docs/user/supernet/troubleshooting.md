---
title: Supernet Troubleshooting
description: What to check when a mesh peer is unreachable or the mesh shows an error.
guide: user
version: 0.3.0
last_updated: 2026-12-14
maturity: preview
---

# Supernet Troubleshooting

If a peer is unreachable:

1. Run `os-cfg mesh status`. `degraded` means the computer is using its last
   rules because the portal is unreachable, or every path is relayed. `revoked`
   means the account took this computer off the mesh: an administrator
   disconnected it, the person it belongs to was removed, or it was reported
   lost. An administrator can let a disconnected computer back in the portal;
   a lost one cannot come back.
2. Run `os-cfg mesh path <peer>` and `os-cfg mesh ping <peer>` to see how the
   peer is reached and whether it answers.
3. Ask whether the rules allow it: `os-cfg mesh policy test` (from, to, port).
4. Read the mesh service log: `journalctl -u appmage-meshd -n 50`.

A relayed path is normal on networks that block direct connections (some
offices, hotels and phone hotspots).
