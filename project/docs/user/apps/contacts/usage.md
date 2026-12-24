---
title: Using Contacts
description: Search, favorites, local editing, lists, merge and synchronization limitations.
guide: user
version: 0.2.0
last_updated: 2026-12-14
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/contacts/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Using Contacts

- Open the launcher and choose Contacts.
- New Contact in the title bar, File → New Contact or `Ctrl+N` opens the local
  contact editor (`contacts.editor.open`; nothing is created until you save).
- `Ctrl+F` opens the title bar's search (an icon on a narrow window). Filter by
  source, list, favorites, phone or email.
- Star a person in the detail pane to mark a favorite.
- Select several people for merge, list membership or deletion.
- Create/delete lists in the sidebar. Deleting a list never deletes its people.
- The title bar's Sync button or `F5` requests source synchronization and reloads the list.
- Escape dismisses the current modal.

The editor writes local contacts only. Connected account records can be viewed
but this editor does not implement remote writes. Names and contact details are
escaped as text, even if a name contains markup.

Delete and merge are destructive: identify exact records and obtain appropriate
user authorization. Do not use broad searches as deletion targets. Agents should
read back stable IDs and relevant fields after a mutation; failures are not success.

Sync reports individual source success/error, coalescing or throttling. It proves
local aggregate readback, **not remote freshness**. A failing list request appears
as a refresh error, not a silently empty address book.

Calling, WhatsApp, email, clipboard and account management do not yet have
Contacts semantic commands or completed Contacts qualification. That does not
make another subsystem's existing RPC unavailable: for an authorized request,
read the exact contact, then discover the owning Phone/Mail/Chat/Settings
command/RPC and verify its result. Do not invent a Contacts alias, claim remote
delivery from a launch receipt, or trigger communication merely by inspecting
a contact. Clipboard permission requirements still apply.

Copy buttons show success only after the browser accepts the write. A pending
write is not success; denied/unavailable access shows a warning and explanatory
label. Copy Info preserves literal text, including characters such as `&` and
`<`, rather than copying HTML entities. Permission requirements are unchanged.

## Expected behaviour

This section is the specification the app and its tests implement.

### Reading the address book

- A contact is opened and read by its exact id. A read that fails (service or
  storage unavailable) is an error. It is never treated as "this contact
  doesn't exist", and a delete is never confirmed from such a failure.
- When the list can't be loaded, the list keeps what it last showed and a
  visible notice says loading failed and why. A failed load never looks like
  an empty address book or an empty search result. The notice clears on the
  next successful load.
- When sources or lists can't be loaded, the sidebar keeps what it last
  showed instead of emptying.

### Errors from actions and dialogs

Any action that fails (save, delete, merge, add to list, create or delete a
list, favourite, sync) shows its reason in a visible notice in the window.
Dialogs keep their input and show the reason inline when their own save
fails. Failures are logged through the structured logger, never the raw
console.

### Synchronization honesty

**Sync** asks every enabled source to synchronize, then re-reads the local
book. It reports success only when every source succeeded. When one fails,
the sync is reported as failed and names the source and its reason, and the
other sources are still synchronized and re-read. A malformed or missing
service answer is a failed sync. A sync that was throttled or joined to one
already running is reported as such, not as a fresh sync. Local readback
never proves remote freshness.

### Deleting synced contacts

- Deleting a contact removes it from this computer only. A synced contact
  stays in its account, and the question before deleting says so. Later syncs
  do not bring it back here. Removing the account and adding it again does.

### Contact data trust rules (vCard and synced records)

Names, numbers, addresses, notes and photos from connected accounts (vCard
or provider records) are untrusted text. They are written to the window as
text, never as markup. Only `http(s)`, `mailto` and dialable `tel` links
open, through the system's open-with route. Photo addresses are
allow-listed. Contacts has no vCard export.

[Overview](../contacts.md) · [Development](development.md)
