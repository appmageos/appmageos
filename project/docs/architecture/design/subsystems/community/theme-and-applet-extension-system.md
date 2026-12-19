---
title: Theme and Applet Extension System
status: draft
date: 2026-06-29
description: Technical preview documentation for Theme and Applet Extension System.
guide: architecture
version: 0.1.0
last_updated: 2026-10-14
maturity: planned
---

# Theme and Applet Extension System

## Package and contribution ownership

The required package/source layout and control contract are in
[Application Structure and Control Specification](../web-runtime/app-spec.md).
Applet/widget contributions use the same package envelope and component-owned
command/state adapter and package-owned Markdown docs as applications; no separate agent catalog.
Bundled shell contributions may live under `desktop-shell`; independently
installed contributions remain package-owned. Type identity and panel/widget
placement identity are distinct. A package may export both an app and contributions.

Current implementation is narrower: `OsDesktopPanel` dynamically mounts known
applet types; `OsDesktopCanvas` renders catalogued widgets internally;
`AppCenterService` installs/applies trusted bundled content records. This is not
an isolated arbitrary third-party JavaScript extension loader. Untrusted code
must not mount in the privileged desktop page; its frontend host/broker is a
separate security prototype before support is claimed.

