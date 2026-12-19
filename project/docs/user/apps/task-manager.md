---
title: Resources
description: Inspect system metrics, workloads, processes, services and startup entries.
guide: user
version: 0.2.0
last_updated: 2026-10-14
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/task-manager/docs/index.md by just agent-catalogue. Edit that source, not this publication input. -->


# Resources

Resources (the system monitor) provides overview/performance and application/process/service/
startup views. It consumes the shared metrics stream; opening it does not start
an independent sampler.

- [Usage and safety](task-manager/usage.md)
- [Development and tests](task-manager/development.md)

Discover `org.appmage.TaskManager`, launch/reuse it and resolve the exact ready
window. Views are internal panels, not URL subroutes. Read current monitoring
scope, freshness and table data before acting; process command lines are not
exported by semantic state readers.
