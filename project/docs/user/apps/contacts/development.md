---
title: Contacts Development
description: Component ownership, shared service boundaries and repeatable regression tests.
guide: developer
version: 0.2.0
last_updated: 2026-10-21
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/contacts/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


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
