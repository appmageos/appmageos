---
title: Chat workflows and safety
description: Precise destinations, readback and messaging privacy.
guide: user
version: 0.2.0
last_updated: 2026-12-14
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/chat/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Workflows

List configured sources and conversations with the owning RPC, select an exact
returned record and read its history/status before acting. The app route remains
`/chat`; filter, conversation, thread and responsive panel state are internal.
The same list-filter callback serves the human dropdown and semantic command.
This verifies the chosen view, not remote synchronization or changes to flags.

The title bar holds the search (`chat.search.set`, Ctrl+F), Sync
(`chat.sync.now`) and New Message (`chat.compose.open`, which opens the dialog
and sends nothing). On a narrow window the search becomes an icon that opens
over the bar; the list's filters and Reset stay above the list.

## Send a message

Confirm provider/source, exact recipient/conversation and content with the user.
Send through the typed owning RPC, then inspect that message's persisted and
provider delivery states. Never claim recipient receipt from dispatch/local
admission alone. Editing, reactions, deletion and attachments likewise require
authorization and exact dynamic identity, followed by owning-state readback.

New Conversation may read contacts. Do not open it merely to discover the app,
create real conversations as tests or dump message contents into diagnostics.
The deliberately small UI state summary omits message content and contact names.

# Behaviour

These rules are the expected behaviour that Chat and its providers implement.
Tests cite them by heading.

## What you are writing

Text and attached files belong to the conversation they were added in. Opening
another conversation leaves them there, and they are back when you return. A
file chosen while you change to another conversation goes to the one where you
pressed Attach. Text is stored on this computer and is still there after Chat
closes; attached files wait only while the Chat window is open.

## Deletes and edits made elsewhere

- **Delete for everyone.** When a message is deleted for everyone on another
  device (for example on the phone), Chat shows that same message as "This
  message was deleted" within a few seconds. Its text, caption and file names
  are removed from Chat's store and from message search. If it was the latest
  message, the conversation list preview shows "This message was deleted"
  instead of the old text. Only the message with that exact provider key
  changes; the conversation and other messages stay.
- **Delete for me.** When a message is deleted only for yourself on another
  device, Chat removes it from the conversation, as the provider's own apps do.
  No placeholder is left.
- **Deleted while Chat was off.** A message that arrives already revoked, in
  history or in the same batch as its delete, is shown as deleted, never with
  its old content.
- **Edits.** When a message is edited elsewhere, Chat replaces the text (or
  the caption) of that same message and marks it "edited". An edit never
  appears as a second, new message, and an edit whose new text cannot be read
  never blanks the old text.
- **Order.** A delete or edit that arrives right after its message is applied
  after that message is stored, never dropped because the message was still
  being saved.
- **Editing your own message in Chat** changes only its text. Photos, videos
  and files attached to it stay.

## Safe rendering

Every name, group subject, message text, preview, search result, reaction and
file name comes from other people and is shown as plain text. Markup in them
(for example `<img onerror=…>`) is displayed literally and never runs.
Formatting (`*bold*`, `_italic_`, `~strike~`, code, links) is applied only
after the text has been escaped, and links open only `http`/`https` addresses.
