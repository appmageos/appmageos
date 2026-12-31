---
title: Chat development
description: App-owned renderer and real store, shared messaging engines and migration tests.
guide: developer
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/chat/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


Specification: `project/docs/architecture/specs/unified-chat-architecture.md`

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

## Voice messages

`VoiceRecorder.js` records; the rules a person sees are V1-V5 in [usage](usage.md). While
recording, each new piece goes to `ChatRpc.keepVoicePiece` and lies on the disk
(`chat/VoicePieces.js`), so a crash loses a few seconds and not the recording. The finished
recording is an ordinary file of the draft: the outbox sends it, and nothing sends it by itself.

## Many chats gone at once

`chat/GoneChats.js` holds the limit of rule D4 in usage. Chats over the limit stay in the list,
`getSources` counts them in `deletedOnPhone`, and only an answer (`ChatRpc.answerDeletedChats`)
removes or keeps them. A provider that lost its data therefore can't empty the list here.

## Group members

The members are never stored: `ChatRpc.getGroupMembers` asks the running WhatsApp program each time and
does not start one. Adding, removing and leaving go straight to it, not through the outbox: a change that
could not be made at once must not happen hours later. Its answer is given for each person, and no answer
is reported as not confirmed (rules G1-G5 in [usage](usage.md)). The commands are outward, so the
Assistant's use of them is asked about.
