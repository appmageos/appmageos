---
title: Office development
description: Current renderer ownership, inactive workspace prototype and lazy private backend boundaries.
guide: developer
version: 0.2.0
last_updated: 2026-10-20
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/office/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


# Current implementation

The app owns its existing root and adapters/ribbons, layout, private vendor
bundles/fonts/worker, synthetic fixtures, linked Markdown and tests. Five existing
Writer callbacks/verifiers become ordinary component command fields; bounded
state observes the real selected tab/adapter. No automation-only model is added.
The older `core/OfficeWorkspaceController` and related workspace UI remain an
unwired prototype, not a second active app or an agent catalog. Their internal
human command dispatcher is not a supported public automation contract. Product
rebuild/review stays deferred; do not activate the prototype during relocation.

OfficeRpc and its genuine persistence helpers are app-private and load on demand.
Shared filesystem, task, identity, document-shell and permission services remain
shared. Runtime RPC validation/authorization and exact source ownership stay
authoritative. Persistent state remains at the existing per-user Office state
paths. Backend I/O uses shared async atomic persistence/locks ([Node API](https://nodejs.org/api/fs.html)).
Recovery IDs are bounded path-safe identities, not arbitrary filesystem paths.

Vendors still load only when an editor is mounted. Preserve relative font/worker
URLs, original bundle bytes/notices and lazy loading; catalog generation never
imports vendors or app code. Test fixtures/backend source are never public assets.
The Office-only Mammoth and SheetJS import libraries also live in this package's
`src/client/vendor/`; Writer/Sheets request them lazily through package-relative
URLs. They are not shared global `/vendor/` dependencies. This source-ownership
change does not qualify format-import fidelity or activate the workspace prototype.

Run `just test-app org.appmage.Office` for actual Writer/model/save regressions
plus owned private-persistence and lifecycle checks. Native migration proof must
use owned tabs/documents, protect existing persisted tab state, lock controller
and document versions and clean up before reporting success. Host stubs do not
qualify real import/export/fidelity or replace an installed document round-trip.
