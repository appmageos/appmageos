---
title: Experience Host — Phase 0B Shared-Shell Benchmark Results
description: Live test-laptop measurements comparing the standalone appmage-experience-host (Model A, Phase 0) against the shared appmage-desktop-shell hosting model (Model B, Phase 0B) — the data that closed the hosting-model decision recorded in environment-host-asset-engine.md §12.
guide: architecture
version: 1.0.0
last_updated: 2026-09-15
maturity: concept
---

# Experience Host — Phase 0B Shared-Shell Benchmark Results

All numbers below are direct `ps`-based measurements on a test laptop, taken the same session Model B was implemented, using the same `ps`/`/proc/[pid]/stat` sampling methodology as Phase 0's standalone-host benchmark. No number here is estimated.

## Method

Model B was implemented in `subsystems/web-runtime/shell/src/`: `desktop.rs`'s `is_transparent_overlay_surface(id)` helper generalizes the layer-shell/transparency/input-region handling to a new `experience_overlay` id; a new `experience_bridge.rs` module (hardened per the requirements in `experience-host-shared-shell-hosting-model.md` §3) is installed on that window's `UserContentManager` instead of the shared desktop bridge; `connect_web_process_terminated` is wired for crash detection.

An `experience_overlay` window was created/destroyed live via `os-cfg ui eval` against the already-running `desktop` surface, posting `create_window`/`destroy_window` actions to the (trusted, first-party) `"desktop"` message handler — exactly the mechanism the OS's own desktop JS already uses, not a new transport. Each Experience content URL reused the exact tree-shaken Babylon bundle, frame scheduler, and bootstrap page built in Phase 0 (`subsystems/web-runtime/experience-host/assets/`), served via `file://` from the same path already deployed to the test laptop.

## Results

| Step | Shell RSS | Shell RSS delta | NetworkProcess RSS | Experience WebProcess RSS | Experience WebProcess CPU |
|---|---|---|---|---|---|
| 0. Baseline (no Experience) | 274,332 KB | — | 85,444 KB | n/a | n/a |
| A. Blank page created | 288,604 KB | **+14,272 KB** | 86,220 KB (+776 KB) | 279,568 KB | 4.1% → 2.3% (settling) |
| A. Destroyed | 288,568 KB | (residual) | 86,028 KB | — (process gone) | — |
| B. Raw WebGL created | 300,872 KB | +12,304 KB vs. prior | 86,076 KB | 284,224 KB | 4.8% |
| B. Destroyed | 300,776 KB | (residual) | 86,032 KB | — (process gone) | — |
| C. Tree-shaken Babylon, STATIC scheduler | 301,320 KB | +544 KB vs. prior | 86,280 KB | 342,236 KB | 9.9% → 5.6% (settled, not 0%) |
| C. Destroyed | 301,216 KB | (residual) | 86,256 KB | — (process gone) | — |
| D. Same content, ANIMATED scheduler | 301,904 KB | +688 KB vs. prior | 87,920 KB | 346,032-348,520 KB | 40.4% → 34.4% |
| E. Final destroy | 301,816 KB | **+27,484 KB vs. baseline (0), across 4 cycles** | 86,052 KB (+608 KB vs. baseline) | — (process gone, confirmed via `ps aux` process-list diff) | — |

Separately, a direct same-content comparison of `bounded` (opaque) vs. `overlay` (transparent) surface mode, both STATIC scheduler:

| Mode | WebProcess RSS | CPU at t0 | CPU at t+3s |
|---|---|---|---|
| bounded (opaque) | 340,380 KB | 7.2% | 4.5% |
| overlay (transparent) | 343,300 KB | 8.4% | 5.2% |

Confirms the non-zero static CPU is **not** a transparency/overlay-mode artifact — both surface modes show it, so it's specific to running inside the already-active shared shell process rather than to any particular surface mode.

## Comparison against Phase 0 (Model A, standalone host)

| | Model A total (standalone) | Model B incremental (shared) | Reduction |
|---|---|---|---|
| Blank page | 446,140 KB (168+67+212 MB) | ≈288,564 KB (14+0.8+280 MB, host+net+web delta) | ≈157,576 KB (~35%) |
| Tree-shaken Babylon, static | 635,852 KB (235+67+333 MB) | ≈342,780 KB (0.5+0+342 MB) | ≈293,072 KB (~46%) |
| Tree-shaken Babylon, animated | 653,348 KB | ≈346,720 KB (0.7+2+348 MB, approx.) | ≈306,628 KB (~47%) |

The reduction is concentrated exactly where the architectural analysis predicted (`experience-host-shared-shell-hosting-model.md` §5): the second full host UI process (~150-235MB in Model A) and second NetworkProcess (~67MB in Model A) are both avoided; the Experience WebProcess itself (the one component that structurally cannot be shared, since sharing it would mean sharing the actual JS/renderer with the avatar) accounts for nearly all of Model B's incremental cost and is comparable in size to Model A's own WebProcess line.

## Findings requiring follow-up (not blockers, per the stated stop conditions)

1. **Static-scheduler CPU is not zero in the shared-process model** (~4.5-9.9%, settling but not reaching 0%), unlike the clean 0.0% measured for the identical frame-scheduler code in Phase 0's standalone host. Confirmed not mode-specific (bounded and overlay both show it). Likely cause, unconfirmed: cross-WebProcess Wayland/compositor frame synchronization overhead specific to running as one of several active surfaces sharing one Wayland client connection, versus being the only surface on the display (the standalone-host case). Needs further investigation before "static CPU effectively zero" can be marked fully passed for Model B.
2. **Shell process RSS does not fully return to its pre-Experience baseline after teardown** — a ~27,484 KB (~27MB) residual accumulated across 4 create/destroy cycles in this run (~7MB/cycle average). Plausibly ordinary allocator fragmentation (glibc malloc not returning freed pages to the OS immediately) rather than a real per-cycle leak, but this was only tested across 4 cycles — needs a longer-run test (dozens of cycles) to confirm the residual plateaus rather than growing unbounded.
3. **NetworkProcess RSS residual** is negligible (+608 KB after the full test sequence) and not a concern.

## Zero-resident confirmation

Across every create/destroy cycle in this benchmark, the dedicated Experience WebProcess pid changed (confirming a genuinely new process each time, not reuse) and was absent from `ps aux` immediately after each `destroy_window` call. The final process listing after the full sequence showed exactly the shell's own pre-existing WebProcesses (avatar/panel/desktop) and one NetworkProcess — no orphaned or leftover Experience-specific process at any point.
