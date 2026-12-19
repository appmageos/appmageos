---
title: Contacts
description: Browse and organize your combined address book using human UI or verified agent commands.
guide: user
version: 0.2.0
last_updated: 2026-10-14
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/contacts/docs/index.md by just agent-catalogue. Edit that source, not this publication input. -->


# Contacts

Contacts combines local contacts and connected address books into a single
aggregate. Launch `org.appmage.Contacts` or choose Contacts in the launcher.
The URL `/contacts` is the entrypoint; filters, selection and dialogs are internal
state, not URL subroutes. An exact `contactId` can select an existing record.

[Usage and safety](contacts/usage.md) · [Development and tests](contacts/development.md)

Agents discover the generated application contract, resolve the exact live
window/generation, then use structured RPCs or component commands. Commands and
human panes share one executor. Mutations verify through the owning contacts
service, not merely an optimistic UI update. Generated contracts, not this guide,
are authoritative for callable IDs and input schemas.

Default state is bounded and excludes contact names, numbers and notes. Explicit
list/detail queries return limited contact content; do not include private
address-book data in logs or unrelated model context.
