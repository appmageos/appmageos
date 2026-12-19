---
title: Screenshot Tool Architecture
description: Package-owned transient capture component and shared OS capture infrastructure.
guide: architecture
version: 0.2.0
last_updated: 2026-10-14
maturity: preview
---

# Screenshot architecture

See [Application Structure and Control](../app-spec.md) for the common contract.
The canonical Screenshot guide/developer notes are in
`subsystems/web-runtime/apps/screenshot/docs/`.

The manifest declares `org.appmage.Screenshot` as a transient launch. Registry
launch, Print Screen and Quick Settings retain the existing modal surface host.
`OsSystemOverlay` loads the real `ScreenshotTool` through the package catalog,
passes authoritative viewport and transient-target readers, and retains native
exclusive-keyboard/input-region policy. It does not create a capture window.

The capture component owns an independent managed command/state scope in the
shared UI controller. It never adds capabilities to or destroys its parent's
contract. Human controls and agent commands share execution, validation and
verification. Disposal releases its own bindings, subscriptions and pointer
listeners. Controller generation, component incarnation and transient request
generation are distinct safety boundaries.

`ScreenshotModel` holds capture mode, selected authoritative window, region,
cursor inclusion and target validation. Geometry translates overlay coordinates
to output coordinates using actual visible-panel insets and scale; capture
revalidates asynchronous geometry/target changes. Window capture uses
authoritative window geometry, not guessed DOM positions.

Shared `SystemRpc` and screenshot/screencast helpers remain OS infrastructure.
They build argv-only native processes and verify actual artifacts. The panel
recording model/indicator can stop a recording after the modal closes; it is
desktop-owned and will move with desktop-shell, not into the capture app.

Migration tests and installed evidence are recorded separately; source
organization is not exhaustive release qualification. Canonical guidance
describes privacy, clipboard truthfulness and recording finalization.
