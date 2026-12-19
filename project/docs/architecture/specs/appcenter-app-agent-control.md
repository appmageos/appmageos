---
schemaVersion: 1
id: architecture/specs/appcenter-app-agent-control
title: App Center App Agent Control
description: App Center component-owned capabilities, package ownership, task verification and safety boundaries.
guide: architecture
version: 0.2.0
created: 2026-10-04T17:00:00.000Z
updated: 2026-10-04T17:00:00.000Z
tags:
  - agent-control
  - built-in-apps
  - app-center
links:
  - architecture/specs/built-in-app-agent-manifest
  - architecture/specs/text-editor-app-agent-control
last_updated: 2026-10-14
maturity: preview
---

# App Center App Agent Control

## Status

The app migration moves `org.appmage.AppCenter` into `apps/app-center` with its manifest,
layout/root, real operation/selection model, private catalog-state helpers,
linked Markdown and app tests. Sixteen command fields and four state fields
share the common component lifecycle/executor. Removed app-specific Feature,
CommandRegistry and AI JSON. Host suites pass 110 tests (21 app/ownership and
89 existing shared provider/catalog tests). Current installed migration evidence
is recorded separately; this is not exhaustive provider or release qualification.
The installed default/1000 no-install run passes nine positive read/control
jobs, mounted human bindings, stale-generation refusal and owned cleanup.
Calculator details/launch/hide are blocked by the existing cache-dependent
installed catalog gap. Negative-only provider cases are reported
separately, never counted as completed update/content/container operations.

## Architecture

```text
Component command/state fields -> common ApplicationContract executor -> AppCenterModel -> existing workspace/task code + shared RPCs
```

`AppCenterModel` retains operation validation, selected/catalog data, refusals
and notifications. Existing rendering, task tracking and human action queuing
are preserved. Controls call `runCommand` into the common executor; errors remain
visible in the status line. `submitChange` remains the owning installation helper.
The common lifecycle registers fields after construction, without a per-app registry.

The manifest preserves `/app-center`, singleton policy, aliases, dimensions and
the existing `app` command category. Discover/Manage are internal views, not routes.
Provider/RPC/task services remain shared with Settings and desktop consumers.
Schemas derive from literal component/model constants. Styles are an unchanged
static class field, avoiding an unrelated module-level assignment that would
conservatively mark source constants unknown. The new content command field
does not shadow the existing `applyContent(button)` UI method.

## Safety rules

- Every system-changing command needs `confirm: true` (a human click is the confirmation).
- The model never prompts for the administrator unlock. A subsystem install/removal without the held token fails with `ELEVATION_REQUIRED`; the human unlock dialog runs in `OsAppCenterApp.humanChange` before the command.
- Install, uninstall and update are checked against the record's state (installed, built-in, update available) and refuse while a task for the application is running.
- Repository URLs: `http`/`https` without credentials, or a local `file:` URL (host empty or `localhost`, absolute normalized path, no query or fragment); ids `[A-Za-z0-9][A-Za-z0-9._-]{1,63}`; the format must be a known provider.
- Verification of `appcenter.app.change` is task **admission** only. Completion is a separate read of `appcenter.tasks` and `AppCenterRpc.listInstalled`.

## Test matrix

| Area | Evidence |
| --- | --- |
| Contract / registration | `tests/appcenter-agent-control.test.js`: strict schemas, real `UiController` duplicate rejection, single attach, no direct mutation RPC in handlers |
| Domain / backend | confirm, state mismatch, running-task, elevation, admission verification, launch window check, hide reload, repository and container rules, bounded logs |
| Persistence / concurrency | human queue with the real contract held busy for 5.5 s (mock timers); ordering and failure isolation |
| Human bindings | static: every handler routes to its command; live: real tab, typing, row, dialog-close, Open and hide clicks |
| Lifecycle / errors | stale and closed window, subscription release, failures shown in the status line |
| Live | `scripts/test/appcenter-live-contract.mjs` (default mode installs nothing; `fixture` mode uses a loopback catalog) |
| Existing suites | `tests/app-center-catalogs.test.js` and `tests/app-center-rpc-ownership.test.js` updated to follow the code into the domain (behavioral assertions kept) |

## Explicit gaps

- No positive live coverage for **update**, **package/flatpak/Android/subsystem installs**, **container control/logs** and **applying content**: the test machine has no such fixtures, and the live script proves only that they are refused for invalid or unconfirmed input. The inventory marks these jobs `livePositive: false`.
- Human-only controls (administrator lock/unlock, copy address, open container web page or command line, Website link, Featured carousel) are not commands.
- A completed install task row stays in the task history after the fixture run.
- Previously the repository form accepted any `https:`, `http:` or `file:` URL; the same set is accepted now, with the extra checks above.
