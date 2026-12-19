---
title: Mail
description: Read and manage unified mail using shared RPCs and an observable human/agent application.
guide: user
version: 0.2.0
last_updated: 2026-10-20
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/mail/docs/index.md by just agent-catalogue. Edit that source, not this publication input. -->


# Mail

Prefer owning Mail RPCs for messages, threads, drafts, flags, folders, outbox and
provider status. Use the generated app contract to discover them. For presentation,
resolve the exact Mail window/controller/generation, inspect its deliberate live
view state and stable menu entries, and use semantic commands/menu execution.
Raw UI controls are a fallback; CSS positions and translated labels are not IDs.

[Workflows and safety](mail/usage.md) · [Development and testing](mail/development.md)

View readiness is not proof of provider availability or delivery. Inspect the
same dynamic message/thread/outbox ID through the owning RPC after mutation.
Sending communicates externally: confirm account, recipients and content with
the user. Never treat a queued outbox record as delivery to the recipient.
