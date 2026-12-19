---
title: Remote Desktop Troubleshooting
description: Diagnosing WebRTC streaming, network, and audio latency issues.
guide: user
version: 0.1.0
last_updated: 2026-08-11
maturity: preview
---

# Remote Desktop Troubleshooting

Diagnosing WebRTC streaming, network, and audio latency issues.



## Diagnostics

If remote desktop streaming experiences low framerates:
- Ensure GPU hardware acceleration is enabled in host hypervisor.
- Verify WebRTC STUN/TURN server connectivity.
- Inspect session server logs: `journalctl -u user-session-server@1000 -f`.

