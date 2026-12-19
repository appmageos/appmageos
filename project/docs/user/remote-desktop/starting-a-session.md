---
title: Starting a Remote Session
description: Connecting to a machine from your AppMage Account in the browser.
guide: user
version: 0.1.0
last_updated: 2026-12-08
maturity: preview
---

# Starting a Remote Session

Connecting to a machine from your AppMage Account in the browser.



## Connection Workflow

1. Sign in to your **AppMage Account → Machines**.
2. Select target machine card → click **Remote Desktop**.
3. Choose **Shadow Mode** or **Private Mode**.
4. The WebRTC streaming pipeline (PipeWire + GStreamer + `webrtcbin` + custom Wayfire plugin) initializes and displays the remote desktop canvas inside your web browser.

