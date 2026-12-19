---
title: Mail development
description: Real state-store ownership, shared mail engine boundaries and deterministic migration tests.
guide: developer
version: 0.2.0
last_updated: 2026-10-20
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/mail/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


# Development and testing

The package owns its root, sidebar/list/detail/composer, actual client state store,
layout, linked Markdown and tests. The store remains ordinary app logic; there is
no new Domain/Feature/CommandRegistry or parallel AI description. Root command/state
fields invoke/observe that same store, and stable menus retain their real callbacks.
Do not expose arbitrary store internals as public state or clone Mail RPCs into UI.

MailRpc, unified storage/providers, online-account services and shared TipTap
remain OS infrastructure also consumed elsewhere. This frontend package does
not own them merely because it renders them. Existing RPC ownership/runtime
validation stays authoritative. Component helpers use the shared validation,
incarnation, readiness, execution and cleanup path; generation parses source.

Destroy the app's exact socket/window observers, store subscribers, resize/sync
timers and editor work. Listener removal needs the same callback identity and
capture setting ([DOM API](https://developer.mozilla.org/en-US/docs/Web/API/EventTarget/removeEventListener)).
Use `just test-app org.appmage.Mail` plus `just test-mail-live <instance> <uid>`
after a reserved source-derived sync. The native runner refuses any existing Mail
window/account/message/draft/outbox, verifies exact-incarnation commands and real
menu/composer bindings, remounts, then checks preferences and mailbox unchanged.
It does not type message content or install an account. Empty-account native proof is not provider/send/
attachment/delivery qualification. No genuine mailbox is a disposable fixture.
