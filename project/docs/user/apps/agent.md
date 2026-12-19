---
title: Assistant
description: Agent-first control of Assistant threads and deliberate window state without duplicating the shared AI runtime.
guide: user
version: 0.2.0
last_updated: 2026-10-20
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/agent/docs/index.md by just agent-catalogue. Edit that source, not this publication input. -->


# Assistant

The Assistant window is the built-in `org.appmage.Agent` application. Discover
its generated app contract and prefer owning Assistant RPCs for history, turns,
threads, tool proposals and voice operations. Presentation uses an exact live
window/controller/generation and component command/state fields. Internal filters
and thread IDs are not artificial URL subroutes; the entry route is `/agent`.

[Workflows and safety](agent/usage.md) · [Development and tests](agent/development.md)

A ready window is not proof a chat/voice provider is usable. Live summaries omit
prompts, history text, tool arguments and credentials. UI coverage is partial;
use the owning runtime's state for authoritative turn and delivery verification.
