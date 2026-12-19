---
title: Discovering System Capabilities
description: Inspecting available RPC endpoints, argument schemas, and event topics.
guide: user
version: 0.1.0
last_updated: 2026-08-11
maturity: preview
---

# Discovering System Capabilities

Inspecting available RPC endpoints, argument schemas, and event topics.



## Discovering RPC Endpoints

Use `os-cfg` to discover endpoints live:

```bash
# List all registered RPC endpoints
os-cfg rpc call WallpaperRpc.getWallpapers --uid 1000
os-cfg rpc call DesktopAppRegistryRpc.getRegisteredApps --uid 1000
```

