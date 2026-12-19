---
title: Supernet VPN Issues
description: Resolving peer connection failures on the mesh.
guide: user
version: 0.3.0
last_updated: 2026-12-14
maturity: preview
---

# Supernet VPN Issues

Resolving peer connection failures on the mesh.

## Supernet Diagnostics

Check the state with `os-cfg mesh status` and how a peer is reached with
`os-cfg mesh path <peer>`. The mesh service log is
`journalctl -u appmage-meshd -n 50`. See
[Supernet Troubleshooting](../supernet/troubleshooting.md) for the full steps.
