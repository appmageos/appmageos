---
title: Task Manager development and tests
description: Component capabilities, shared sampler/chart ownership and fixture boundaries.
guide: developer
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/task-manager/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


Specification: `project/docs/architecture/specs/task-manager-app-agent-control.md`

# Development and tests

The manifest, layout, root, real monitoring/operation model, guides and tests
belong to this package. Commands and state readers live in the component and
use the common SDK/executor. Existing UI rendering/action queues and process
identity/elevation verification are retained.

System metrics/process RPCs stay shared. The SDK re-exports the existing
telemetry chart helper also used by desktop widgets; it is not copied into
Task Manager. No private backend or duplicate sampler is introduced.

`ApplicationEnder.js` ends one application; `ApplicationEnder.ownsProcesses` is the one rule
for which processes may be signalled.

Run `just test-app org.appmage.TaskManager` for model, real-component, schema,
redaction, human binding, confirmation/identity, concurrency and teardown tests.
`just agent-catalogue --check` verifies source-derived contract drift.

Under an exclusive instance reservation, `just test-task-manager-live <instance>
<uid>` uses owned current-user synthetic fixtures only. Optional `scope`,
`native` and `complete` modes require real human approval; `complete` additionally
requires explicit cross-user fixture authorization. Do not infer these gates
from ordinary read/owned-fixture success. Installed evidence is not release-image
qualification and must preserve unrelated processes and app state.

[Overview](../task-manager.md) · [Usage](usage.md)
