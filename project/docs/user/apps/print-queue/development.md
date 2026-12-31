---
title: Print Queue Development
description: Component fields, real model and shared CUPS backend ownership.
guide: developer
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/print-queue/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


Specification: `project/docs/architecture/specs/print-queue-app-agent-control.md`

# Development

`src/client/components/OsPrintQueueApp.js` owns rendering and command/state
fields. `src/client/PrintQueueModel.js` retains destination/job validation,
refresh, readback and subscriptions. Human buttons and agents use the same
shared executor; no app-specific Feature/Registry/manual UI registration.

CUPS operations stay on shared `SystemRpc`, also used by Settings. A frontend
app using a shared RPC does not own that backend. Run `just test-app
org.appmage.PrintQueue` and `just agent-catalogue --check` on the source tree.
Under a matching reservation, `just test-print-queue-live <instance> <uid>`
adds a paused printer of its own that leads nowhere, sends it one job, cancels that in the
window, prints it again and cancels it with the command, checks each result with the print
system itself, and removes the printer. No other printer or job is touched. With
`administrator` as third argument it resumes and pauses that printer; somebody has to
answer the administrator's question in the window (on a dev image `just instance auth-prompt`).

`tests/qualification.json` holds the reviewed jobs. Whether paper comes out of a real
printer is not tested by any of this. [Back](../print-queue.md).
