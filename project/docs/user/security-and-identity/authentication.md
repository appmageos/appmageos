---
title: Authentication & PAM Elevation
description: Password verification, PAM authentication, and session boundaries.
guide: user
version: 0.1.0
last_updated: 2026-08-11
maturity: preview
---

# Authentication & PAM Elevation

Password verification, PAM authentication, and session boundaries.



## Session Boundaries

Session authentication runs through standard Linux PAM modules. Desktop session IPC operates over isolated per-user Unix domain sockets (`/run/appmage/sessions/<uid>/transport.sock`).

