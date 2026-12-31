---
title: Media development and tests
description: App-owned views/controllers/backend, passive models and shared capability lifecycle.
guide: developer
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/media/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


Specification: `project/docs/architecture/specs/media-player-architecture.md`

# Development and tests

The package owns its manifest/layout/root, view helpers under components, actual
playback/workspace/queue states and controllers, shortcuts, private Media RPC and
library/database/provider helpers. Component command/state fields replace the
Feature/Registry modules; the shared executor remains the only capability engine.
AudioEngine, file/window/system services and asynchronous SQLite remain shared.
Private descriptors load Media on demand through the normal session router.

Create passive state before helper subscription; initialize side-effectful
backends/controllers before readiness. Preserve backend events, bounded queue
revisions and position-query behavior rather than streaming every frame into the
agent journal. Human controls/shortcuts use the same real controllers/executor.

Run `just test-app org.appmage.Media` and `just agent-catalogue --check`.
Installed tests require exclusive reservations and idle playback, use owned
synthetic media, lock exact controller/generation and restore storage/audio settings.
The fixture snapshots browser storage before launch via the exact-generation
same-origin desktop, keeps a private recovery file, and uses one native close
authority before checking both window/controller disappearance and storage readback.
`just test-media-live <instance> <uid> jobs` does every job of
`tests/qualification.json` with files, playlists and a station of its own; the files'
names stay in the play history. `person` needs somebody to press F twice and to choose a
file. Neither has been run on an installed system yet.
Keep playback, independent seek/readback, search/playlist, video codec/runtime and
lifecycle evidence distinct. Migration does not qualify audible output or every
external station/codec.

[Overview](../media.md) · [Usage](usage.md)
