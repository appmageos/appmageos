---
title: App Center development and tests
description: Package ownership, component capabilities and safe validation modes.
guide: developer
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/app-center/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


Specification: `project/docs/architecture/design/subsystems/web-runtime/apps/unified-app-center.md`

# Development and tests

The package owns its manifest/layout, root component, actual operation/selection
model, catalog-state helpers, linked Markdown and component suite. Command/state
fields use the common SDK/executor. Human buttons, forms and menus retain their
existing callbacks and serialized action path. There is no app-specific Feature,
CommandRegistry or AI JSON layer.

App Center RPC/service, task runner and provider implementations remain shared:
Settings, the panel and desktop use their capabilities too. Do not move them
behind an app-private backend just to match the folder name.

The title bar is the shell's standard (`titlebarSpec()` in the root component;
see the app spec's "Title bar"): every item is one of the commands above, except
the administrator unlock, which stays a human-only `onActivate`. UI batches and
the live contract address the view switch and search by `data-command`
(`[data-command="appcenter.view.set"][data-value="manage"]`,
`input[data-command="appcenter.search.set"]`), or better with a `semantic`
command step.

Run `just test-app org.appmage.AppCenter` for component/control, strict schema,
elevation/refusal, task verification, queue/concurrency, bounds and lifecycle
tests. Shared provider regression tests remain in the platform's
`tests/app-center-catalogs.test.js`; they reference the package's real client
helpers, not a duplicate implementation. `just agent-catalogue --check` detects
source-derived contract drift.

Under an exclusive reservation, `just test-appcenter-live <instance> <uid>`
tests installed read-only discovery/control and owns its window/preferences.
It installs/removes/updates nothing. Optional `fixture` mode requires explicit
authorization for an owned loopback content extension. Privileged/provider and
native human gates remain distinct; a passing read-only run is not exhaustive
software-installation or release-image qualification.

[Overview](../app-center.md) · [Usage](usage.md)
