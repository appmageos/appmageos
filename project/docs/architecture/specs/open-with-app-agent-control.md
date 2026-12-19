---
schemaVersion: 1
id: architecture/specs/open-with-app-agent-control
title: Open With App Agent Control
description: Open With package, component-owned capabilities, verification and supported job boundaries.
guide: architecture
version: 0.3.0
created: 2026-10-03T23:46:52.444Z
updated: 2026-10-04T14:00:00.000Z
tags:
  - agent-control
  - built-in-apps
  - open-with
links:
  - architecture/specs/built-in-app-agent-manifest
last_updated: 2026-10-14
maturity: preview
---

# Open With App Agent Control

## Status

The package migration moves the existing chooser into `apps/open-with/`: manifest, layout,
root, real model, linked Markdown and tests. Five commands and two states use
component fields and the common executor/lifecycle. The old Feature/Registry and
AI JSON are removed; the reviewed test-only job plan is in
`apps/open-with/tests/qualification.json`. Migration evidence is tracked separately.
Historical test-machine qualification below is dated evidence, not proof for changed
source. Release-image and arbitrary third-party readiness remain separate gates.

## Architecture

```text
OsOpenWithApp command/state fields -> shared ApplicationContract -> OpenWithModel -> shared registry/window RPCs
```

The chooser closes only after the component's submit verifier passes
(`OpenWithModel.closeAfterVerified`); `submit()` alone never schedules closing,
and failed verification leaves the window open. Canonical guidance belongs in
`apps/open-with/docs/index.md`, not generated or separate AI metadata.

- **One registration.** The shared ComponentBase lifecycle discovers helper-marked fields after construction, registers readiness and disposes them. Duplicate registration still throws on the real controller. There is no app-local registry attachment or private proxy.
- **Model-owned submit.** Existing submission logic and typed failures are retained: launch, independently observe a window/process, only then optionally persist/read back the MIME default, and return. The component verifier rereads both before scheduling close. A failed launch never writes a default; failed persistence/verification does not report success.
- **Independent verification.** `verifySubmit()` re-reads the association store and the window/process list after execute. Selection, other-apps and always-use are checked against the rendered DOM (`renderedState()`), not only the model. `open-with.cancel` has no in-window verification (`verification.supported: false`); the live script observes the window and controller disappearing.
- **Validation.** `selectApp` accepts only registered ids and never the chooser itself (previously any string was accepted when the lists were empty, and the chooser could be selected).
- **Bounds and safety.** State truncates the path (4096), mime type (255) and app lists (200 each, with `truncated`); app icons are reduced to `[a-z0-9-]` before reaching a class attribute; the load-error message is set as text, not HTML; `submit` is refused while another is running; a destroyed domain is `STALE_TARGET`.

## Supported jobs

| Command | Input | Verification |
| :--- | :--- | :--- |
| `open-with.app.select` | `{appId}` | model and rendered selection |
| `open-with.other-apps.toggle` | `{visible?}` | model and rendered list |
| `open-with.always-use.set` | `{enabled}` | model and rendered checkbox |
| `open-with.submit` | none | window/process observed; association re-read |
| `open-with.cancel` | none | unsupported in-window (observed externally) |

States: `open-with.state` (`submitting`, `canSubmit`, ...) and `open-with.apps`.

## Test matrix

| Area | Evidence |
| :--- | :--- |
| Unit/shared | `apps/open-with/tests/open-with-agent-control.test.js`: real-component/schema parity, bounded state, selection validation |
| Domain/backend | fake registry behind the real RPC names: success path and order (launch before default), launch rejected / reported failed / not observed, association not persisted, unknown file type, verify re-read failure, double submit; the existing association-service tests |
| Persistence/concurrency | association written only after an observed launch; `submitting` guard |
| UI binding | real `bindCommand` on a button and the checkbox; dynamic bindings released; hostile icon/name never reach markup; rendered-state reader |
| Live integration | `just test-open-with-live <instance> <uid> [submit]`; current migration evidence tracked separately, historical run below |
| Lifecycle/error | real duplicate-rejecting `UiController` registration, disconnect, destroy; stale chooser |
| Locale/privacy/security | no raw markup from app names, icons or errors; bounded state |

## Live scenario (executed on a test machine as UID 1000 after the final sync, both modes passed 2026-10-04, including the Escape-key phase and document-load proof)

Owns fresh chooser windows on a synthetic file; live inspection of the five controls precedes real DOM-click batches against the exact controller instance (other-apps toggle, always-use checkbox, application item, Cancel); the human Cancel click and the `open-with.cancel` command must each make the window and controller disappear. The opt-in `submit` phase refuses if a Text Editor window exists, snapshots `desktop.associations` and the editor's saved tabs, closes only the windows its own submit created, restores both and compares them. The submit phase also persists a recovery snapshot (`desktop.associations` and the editor's saved tabs) under `/var/tmp` before the first mutation, discards it only after both restorations were verified, closes any editor window created after a baseline even when the submit's own verification failed, observes the editor controller disconnecting, and reads the editor's own read-only `text-editor.state` to report document load separately from launch (`document-load`: proven, or unsupported if the editor cannot be read). Passing evidence is printed only after cleanup.

## Explicit gaps

- Enter and Escape are handled by a document key listener (`OsOpenWithApp.handleDialogKey`) that executes `open-with.submit` / `open-with.cancel` through the contract; Enter is ignored while a button, input, link or select has focus.
- `launchApp` returns before the window exists (events are emitted asynchronously); launch confirmation therefore polls, and a reused shared window yields weaker evidence (`reusedExisting`).
- The association store has no "remove" operation, so tests restore the exact `desktop.associations` object through `OSConfigurationRpc`.
- Opening native (non-component) applications is confirmed only by `listRunningApps`, which tracks apps launched through the registry.
