---
title: Contacts Development
description: Component ownership, shared service boundaries and repeatable regression tests.
guide: developer
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/contacts/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


Specification: `project/docs/architecture/subsystems/web-runtime/apps/unified-contacts-architecture.md`

# Contacts development

`app.json` owns launch identity. The app layout loads
`src/client/components/OsContactsApp.js`; panes and modals are sibling components.
`ContactsStateStore` owns reactive list/selection/events; `ContactsModel` performs
validation and service-backed operations. These are real app behavior, not an
automation-only implementation.

The root owns `command(...)` and `state(...)` fields from `@appmage/app-sdk`.
ComponentBase mounts them after construction. Pane callbacks, menus, shortcuts
and agents use that executor, preserving the serialized human command queue.
Do not reintroduce ContactsFeature, CommandRegistry or AI-only description JSON.
The managed list pane owns its UI-state reader in a distinct component scope.
`initializeChild` and parent disposal handle registration/readiness/cleanup;
agents keep its exact `componentInstanceId` when reading child state. Existing
pane operations continue sharing the root commands rather than duplicating them.

`UnifiedContactsService`, storage and `ContactsRpc` stay in the common OS backend:
Calendar, Chat, Mail and Phone also use them. Contacts has no private backend
process. Preserve ownerApps and actual RPC authorization/runtime validation.

## Changes on their way to an account

`updateContact` never writes into a synced record: the difference is kept in the
contact's local record. `ContactOutbox` (`server/contacts/`) notes in
`contact_changes` that the difference has to reach the account, in the same
transaction, and sends it: one job at a time for an account, before each sync
and when the connection comes back (`OnlineGate`). When the account took the
change, its answer replaces the synced record and the local record gives those
values up.

`ContactLossGuard` keeps a sync from emptying either side (usage.md, "Many
contacts at once"). A provider that names complete lists (`completeFor`) also
has `contactsGone(creds, ids, renew, account)`, which asks the account for the
missing contacts and returns those it doesn't have; without it, or when it
throws, nothing missing is deleted. `contactsOwner(creds, renew, account)`
returns a stable id of the account behind the sign-in, or null when it can't be
told. Open questions are kept in `contact_source_state`.

- A provider takes changes when it has `canWriteContact`, `createContact`,
  `updateContact` and `deleteContact`: Google (`googlePerson.js` maps a person and
  merges a change into the latest one; a changed etag means reading again) and
  CardDAV with Nextcloud (`accounts/contacts/CardDavContacts.js`).
- A new contact carries a mark in Google's `clientData`. After a lost answer the
  marked contact is looked for first, by the outbox and by the sync.
- `fetchContacts` answers with `deletedIds` and `completeFor` (the id prefixes it
  lists completely). Only then does a missing contact count as deleted. A
  provider that gives neither only adds and changes.
- Google's lists show a write some minutes late. A list never undoes what was
  written in the last 15 minutes.
- `tests/helpers/fakePeople.js` of the system UI server is a People API in memory
  with these rules. Tests never use a real account.

Run `just test-app org.appmage.Contacts`. App tests cover typed input/readback,
silent failed writes, privacy, pane bindings, sync failure propagation, escaping
and lifecycle. Shared contacts storage/provider tests stay with the shared runtime.
Under an instance test reservation, run `just test-contacts-live <instance> <uid>`.
It refuses an already-open user Contacts window, tracks synthetic records by
exact IDs and removes only those fixtures before closing its owned window.

Clipboard callbacks stay in `ContactsDetailPane`: one local helper invokes the
browser API directly within the click, waits for acknowledgement, handles denial
without false success and invalidates feedback on render/disposal. Copy Info is
plain text, not HTML; HTML escaping remains at DOM sinks only. Failure logs contain
only a bounded error code, never clipboard values or arbitrary native messages.
Feedback/accessible labels use the owning app's translation path.

The installed refusal check replaces `navigator.clipboard` only in its owned
window with an always-rejecting stub, then restores it. It proves mounted human
failure feedback, **not a successful system clipboard write**. The existing
CRUD/modal scenario uses synthetic local contacts/lists, verifies their absence
and locks native teardown to its expected incarnation. Native positive clipboard
delivery and communication/account/provider workflows stay separate gates.

[Overview](../contacts.md) · [Usage](usage.md)
