---
title: Screenshot Tool Agent Control
description: Managed component control, transient identity and independent capture verification.
guide: architecture
version: 0.2.0
last_updated: 2026-10-14
maturity: preview
---

# Screenshot agent control

The required structure is [Application Structure and Control](../design/subsystems/web-runtime/app-spec.md).
Canonical app guidance lives in `apps/screenshot/docs/` under the web runtime;
its manifest is the sole identity/launch authority.

Screenshot's `launch.mode: transient` selects the existing modal `screenshot`
surface. There is no invented URL/layout or separate native window. The actual
`ScreenshotTool` component owns command/state fields and human bindings, using
the shared executor. `ScreenshotModel` retains real selection/window/target
logic; no private Feature/CommandRegistry or borrowed parent registry remains.

Resolve the exact `shell:system_overlay` controller and the advertised
`ScreenshotTool` component incarnation. Read its `screenshot.state` to obtain
the transient request ID/generation. Every mutation validates this separate
transient identity, including after asynchronous geometry/capture work.
Hidden targets refuse; replacement refuses stale work rather than closing a
newer overlay. Multiple component/state owners remain ambiguous.

Generated command/state schemas and provenance are authoritative; do not copy
them into a second catalog. State queries select their actual owner by the
requested state ID when unique, or by an explicit component incarnation.
Recording refresh/stop belongs to the desktop panel and survives capture dismissal.

## Evidence and boundaries

The package suite reuses real component registration and shared capture/recording
regressions. The installed script is `just test-screenshot-live <instance> <uid>`
under an exclusive reservation. It owns temporary markers/windows/artifacts,
refuses user-owned overlays/recordings, verifies decoded PNG pixels and finalized
video frames, and reports success only after cleanup. A recording start is not
a finalized video; clipboard status is separate from saved-image success.

Host and installed migration evidence is recorded separately. Existing historical
qualification is not silently renewed by moving files. Release-image,
multi-output and hardware evidence remain separate. Do not capture unrelated
private content merely to test capability discovery.
