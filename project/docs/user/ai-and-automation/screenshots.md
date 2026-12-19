---
title: Automated Screen Capture
description: Triggering background screenshots via RPC calls for AI vision feedback.
guide: user
version: 0.1.0
last_updated: 2026-08-11
maturity: preview
---

# Automated Screen Capture

Triggering background screenshots via RPC calls for AI vision feedback.



## Background Screenshot RPC

AI agents can trigger background Wayland screenshots directly via RPC:

```bash
os-cfg rpc call DesktopWindowRpc.takeScreenshot '{"name":"agent_verification"}' --uid 1000
```

The image is captured natively via `grim` and saved to `~/.runtime/screenshots/agent_verification.png`.

