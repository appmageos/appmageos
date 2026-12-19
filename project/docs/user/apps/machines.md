---
title: Machines
description: Manage owned local environments, workloads and compute through the same human and agent application.
guide: user
version: 0.2.0
last_updated: 2026-12-12
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/machines/docs/index.md by just agent-catalogue. Edit that source, not this publication input. -->


# Machines

Prefer the structured `machines` commands (the same in the Assistant's `os` tool
and `os-cfg`) and owning Machines RPCs for compute
work, then exact live Machines component commands for navigation/presentation.
Discover the generated application/command/RPC contract, resolve one exact
window/controller/generation, and address entities by ID, never a display name.
Internal environment/catalog scopes and tabs are app state, not URL subroutes.

[Usage and safety](machines/usage.md) · [Development and testing](machines/development.md)

Creating compute, pulling images and running terminal text consume resources or
execute code. Destruction needs explicit authorization and exact owned IDs.
Provisioning admission is not readiness: inspect operation/component state and
the specific verifier scope. Logs can contain secrets; retrieve only a bounded
necessary tail, summarize and never forward credentials. Native approvals remain
real user boundaries, not flags an agent may silently bypass.


## Restore a Box home

After scanning a restored backup in Settings, choose **Restore Box home** in Machines. Select the matching Linux or Wine home and create a fresh Box. Use the recovery copy within a day. Existing Boxes are preserved. Reinstall apps and grant project access separately.

## Idle Boxes

Machines checks Linux and Wine Boxes 15 minutes after use and stops them when empty. Open Terminal sessions and running programs, including background processes, keep the Box running. Opening a tab or launching an app starts it again with its files and installed apps intact.
