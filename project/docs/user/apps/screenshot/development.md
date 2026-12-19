---
title: Screenshot development
description: Package ownership, shared capture backend and deterministic component control.
guide: developer
version: 0.2.0
last_updated: 2026-10-21
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/screenshot/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


# Implementation

[Overview](../screenshot.md) · [Usage](usage.md)

`app.json` owns identity and transient launch. `ScreenshotTool` is the actual
capture component, mounted by the shared system overlay through the generated
package catalog. It owns plain-JavaScript command/state fields and normal human
bindings; there is no wrapper root, private Feature/CommandRegistry or AI JSON.
`ScreenshotModel` holds real selection, target validation and capture state.
`ScreenshotSchemas` provides the same strict literal schemas to execution and
static extraction. Shared component initialization registers only its own scope;
destroying it cannot destroy the parent overlay's commands.

`SystemRpc`, native capture/screencast helpers and native window ownership remain
shared OS infrastructure. This frontend-only package also owns `RecordingSession`
and `RecordingIndicatorApplet`, declared as ordinary `shell:panel` contributions.
The panel loads only these lightweight exports, not the capture UI. Its managed
child lifecycle owns one recording session even without the optional indicator.
The session holds the real recording state and plain command/state fields; the
indicator calls that exact session's command wrapper, never borrowing an engine.
Its unchanged indicator CSS lives on the component and is installed by the shared
style helper; microphone/wakeword/remote-streaming privacy styles remain shared.
Session teardown closes commands/subscriptions and refuses late backend replies.
Closing Screenshot does not close the panel session or stop an active recording.

The source generator reads contribution roots from `app.json` and records their
declared host. It does not infer ownership from the containing desktop process.
Native file/readback verifiers still run through the existing shared RPCs.
Dynamic imports are cached: destroying a component does not unload ESM code;
see [module caching](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Operators/import).

Run `just test-app org.appmage.Screenshot` for package and affected shared tests.
Under an exclusive instance reservation, use `just test-screenshot-live
<instance> <observed-uid>` for owned synthetic capture fixtures. The live script
must refuse user-owned popups/recordings, lock controller/component/transient
incarnations, verify real PNG/video bytes and remove only its own artifacts.
Host tests, migration evidence and release/hardware qualification are distinct.

The live video fixture keeps its decoded synthetic cover visible in the reopened
native overlay, derives screen coordinates from the actual component and checks
spatially uniform decoded video pixels near the synthetic source color. That
fixture-identity proof does not claim lossless RGB. A diagnosis traced the shift
from `[255,0,255]` to `[237,12,237]` as limited-range pixels tagged full-range:
changing only the encoded flag in an owned diagnostic copy restores the color.
The source fix pairs explicit SDR RGB-to-limited-BT.709 conversion with matching
frame/stream metadata. `just test-screencast-colors` tests nine synthetic patches
in the pinned software encoder (maximum channel error 2; deliberately mistagged
negative 21), with no live screen or microphone access. This is not a hardware
encoder/HDR claim or a substitute for the admitted live backend refresh, which
remains pending. The full live gate requires correct color metadata and decoded
pixels; a passing contribution/migration slice cannot bypass it.
It exercises the indicator's real pointer handler
through the exact session engine. Cleanup stops only its acknowledged recording
before removing the cover/output; unknown ownership fails closed rather than
stopping another recorder. Structural migration does not promote the exhaustive
qualification plan: source/job review and all remaining physical jobs stay separate.
