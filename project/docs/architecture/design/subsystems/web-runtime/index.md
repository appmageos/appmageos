---
title: Web-Native Runtime Subsystem
description: Current map of the native shell, per-user server, AppBuilder desktop, transport, application, and resource boundaries.
status: active
author: architecture-team
date: 2026-08-13
guide: architecture
version: 0.1.0
last_updated: 2026-08-13
maturity: preview
---

# Web-Native Runtime Subsystem

AppMageOS combines native Wayland process/surface ownership with web-rendered interface components. Local assets are served on loopback port 7070, while the retired monolithic `os-backend` socket/API design has been replaced by the per-user session runtime.

## Current components

1. **Native shell:** Rust, GTK4, WebKitGTK 6.0, and Layer Shell create system and application surfaces and bridge native lifecycle events.
2. **Per-user runtime:** `user-session-server` separates the gateway from the authenticated session process and communicates over a UID-bound Unix socket.
3. **System UI server:** AppBuilder services, RPC classes, layouts, and the desktop plugin provide built-in applications and desktop behavior.
4. **Transport:** sequenced events and RPC frames cross the local transport; browser/WebSocket paths are gateways into the same session boundary.
5. **Resource access:** file streaming, grants, default-app routing, and privileged operations remain service-owned rather than becoming arbitrary browser filesystem access.

## Reading order

- [OS Core runtime migration](os-core-runtime-migration-specification.md)
- [Session identity and execution boundary](os-session-identity-and-execution-boundary.md)
- [Native OS shell](os-shell.md)
- Framework desktop runtime
- [Desktop plugin architecture](desktop-plugin-architecture.md)
- [Desktop shell integration](../../ui/desktop-shell-integration-architecture.md)
- [Built-in application guidelines](built-in-app-development-guidelines.md)
- [Application file and runtime data](app-filesystem-and-runtime-data-architecture.md)
- [OS UI Controller](os-ui-controller.md)
- [Video and music services](video-services.md) (study and proposal)

The [OS Backend Architecture](os-backend.md), [early system overview](overview.md), and [application package proposal](app-spec.md) are historical/concept documents. They are not current implementation contracts.
