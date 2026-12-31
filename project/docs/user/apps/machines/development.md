---
title: Machines development
description: Package ownership, component helpers, private backend and safe reusable tests.
guide: developer
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/machines/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


Specification: `project/docs/architecture/design/subsystems/web-runtime/machines-app.md`

# Development and testing

The root and existing child views/dialogs live in `src/client/components/`.
Plain component command/state fields own callback, schema and verifier; no
automation-only Domain/Feature/CommandRegistry or separate AI-description file.
Real collections remain on the window. Reusable lookups/readback and observation
helpers are ordinary methods, not an additional registry or mirrored model.
Literal schemas support both runtime validation and deterministic static extraction.

The private backend owns RPCs, genuine managers/stores and the Podman provider. Its explicit
session start preserves lifecycle subscriptions and auto-start. Shared TaskRunner,
Root1, compositor and terminal/native surface transport remain OS services. Incus,
graphics policy and the common provider base also serve the headless machine agent
and remain one shared implementation behind the backend-only SDK compute entry.
There is no app-private compatibility copy or browser access to that SDK entry. Shared
search resolves the qualified owning service rather than importing app code.
Changing private backend ESM requires an admitted session refresh; source sync is
not a live module unload. Development and production immutable filesystems differ;
never install host packages or modify production root to work around capabilities.

Use `just test-app org.appmage.Machines`, generated-contract checks and the owned
migration runner after a reserved scoped sync. Existing engine/download/native
approval qualification is separate. Test inventory belongs in tests, never runtime
guidance. Keep failures and unsupported verification explicit. Linked [usage](usage.md)
is the shared human/agent safety guide; generated metadata owns the exact API list.

The installed harness refuses the graphical-console VM fixture unless `/var` has
10 GiB free. That figure is the fixture's worst case, not a guess: the 5 GiB thin
root disk can fill completely, the image adds up to 150 MiB cached plus its
unpacked volume, and the running OS needs a reserve. Incus pools backed by a btrfs
loop file under `/var` do not give written blocks back after the instance is
deleted. Lower the gate only with a smaller fixture disk, never by assuming the
guest writes little.
