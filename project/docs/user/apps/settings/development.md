---
title: Settings development
description: Ownership, panel discovery, shared state and validation for Settings.
guide: developer
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/settings/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


Specification: `project/docs/architecture/design/subsystems/web-runtime/apps/settings-app.md`

# Settings development

The package owns its layout, root, settings shell, panel renderers/helpers, guides
and tests. Panels keep their existing static metadata/render/bind/save interfaces;
internal views are not synthetic URL routes. The shared OSConfiguration backend
reads panel metadata from this package's generated entrypoint location, without
importing every panel at session startup. Actual panels import on navigation.

What does not apply on this computer is decided by the availability resolver (system-ui-server `helpers/availability.js`), never by a panel. A panel declares what it needs:
`static requires = ["feature:fileSync"]` for the whole page, `data-requires="feature:sync"` on a
card, section or button, or a `data-setting="<group>.<key>"` row whose settings-schema entry has a
`requires` list. The shell (`panels/helpers/settingAvailability.js`) greys it with the resolver's
words and action and follows `availability-changed`; services refuse with the same words.

Root command/state fields read and invoke the real shell. There is no separate
Domain/Feature/CommandRegistry, duplicated search store or manual second contract
connection. Shell changes notify ordinary parent observers. Appearance, presets,
avatar data and resource picker are optional SDK subpaths referencing shared
implementations; their renderers/vendors are not eagerly exported by the SDK.
Shared configuration, identity, audio, storage and elevation services stay shared.

Run `just test-app org.appmage.Settings`, contract generation/drift checks and the
owned native `just test-settings-live <instance> <uid>` runner. Host or migration
checks do not qualify hardware radios, printers, account writes, destructive disk
operations, native approval or every panel. Retain explicit pending coverage.
