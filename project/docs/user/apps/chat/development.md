---
title: Chat development
description: App-owned renderer and real store, shared messaging engines and migration tests.
guide: developer
version: 0.2.0
last_updated: 2026-10-20
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/chat/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


# Ownership and tests

The package owns its manifest/layout, root/children and actual ChatStateStore.
Root command/state fields use that existing model; there is no automation-only
Domain/Feature/CommandRegistry or separate AI description file. Stable menu IDs
preserve original callbacks. Shared ChatRpc, UnifiedChatService, storage/outbox,
providers, contacts and account services remain OS infrastructure. Their actual
runtime validation and authorization remain authoritative.
The original Chat-only stylesheet is package-owned and loaded with its layout;
the genuinely shared contact-suggestion/unread/hover-action rules stay in the
common theme because Calendar and Mail also consume them.

Keep render coalescing; dispose exact socket/document listeners, debounce/frame
work, model observers, media viewer and pending modal work with their owner.
Do not disconnect a shared application transport when a Chat window closes.
Use an owner [AbortController](https://developer.mozilla.org/en-US/docs/Web/API/AbortController/abort)
for modal work and retain exact [listener identities](https://developer.mozilla.org/en-US/docs/Web/API/EventTarget/addEventListener)
for teardown; transport cancellation is not rollback of an admitted send.
Human filter events and agent execution share one validated component helper.
The state/verifier describes only the live view, not backend health or delivery.

Run `just test-app org.appmage.Chat` for package and existing shared backend
regressions. `just test-chat-live <instance> <uid>` uses an owned empty-conversation window and
must leave conversations, sources, messages, drafts and preferences untouched.
Provider/account/send/media functionality needs separate authorized fixtures;
structural migration is not exhaustive Chat or release-image qualification.
