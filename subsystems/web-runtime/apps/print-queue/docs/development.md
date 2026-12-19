---
title: Print Queue Development
description: Component fields, real model and shared CUPS backend ownership.
guide: developer
version: 0.2.0
last_updated: 2026-10-14
maturity: preview
---

# Development

`src/client/components/OsPrintQueueApp.js` owns rendering and command/state
fields. `src/client/PrintQueueModel.js` retains destination/job validation,
refresh, readback and subscriptions. Human buttons and agents use the same
shared executor; no app-specific Feature/Registry/manual UI registration.

CUPS operations stay on shared `SystemRpc`, also used by Settings. A frontend
app using a shared RPC does not own that backend. Run `just test-app
org.appmage.PrintQueue` and `just agent-catalogue --check` on the source tree.
Under a matching reservation, `just test-print-queue-live <instance> <uid>`
checks native discovery, mounted refresh, actual CUPS inspection, invalid targets
and exact teardown without submitting or altering physical print jobs.

Physical printing/pause/cancel/retry require a separate authorized owned hardware
fixture; host model/schema tests do not qualify hardware. [Back](index.md).
