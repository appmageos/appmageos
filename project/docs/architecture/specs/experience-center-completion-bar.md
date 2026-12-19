---
title: Experience Center Completion Bar
description: The measurable bar the Experience Center must clear to be called usable (Bar U) and complete (Bar C), with current status per criterion.
status: accepted
guide: architecture
maturity: preview
version: 1.0.0
date: 2026-10-03
last_updated: 2026-10-04
---

# Experience Center Completion Bar

The Experience Center turns what a user asks for into something they can look at and, where it makes
sense, interact with: learning content (anatomy, the solar system, physics), and interactive content
and games. This document is the bar it must cross before we call it usable, and again before we call
it complete. Criteria are pass/fail and checkable; "unverified" means nobody has measured it yet.

Status legend: **PASS** measured, **PARTIAL** works in part or on one machine, **FAIL** known not to
work, **UNVERIFIED** not measured.

## Principles (non-negotiable)

1. **Fidelity.** What the user asks for is presented as accurately as the available data allows.
   Anything illustrative (invented scale, stand-in model, procedural substitute) is labelled as such
   to the user, never passed off as real.
2. **Stop loudly.** If an accurate presentation needs something we cannot get (no internet and the
   asset is not cached, no matching content), the workflow stops and says exactly what is missing.
   It does not retry in a loop and does not silently substitute.
3. **One command model.** Experiences are driven through the same Commands/RPC/Actions discovery and
   exact-target model as app control (see `built-in-app-agent-manifest.md`, "Experience projects").
   No Experience-only agent API.
4. **Interactive content is first class.** Selection, labels, camera, input modes (`passthrough`,
   `regions`, `exclusive`) and a game loop are supported, not just passive viewing.

## Bar U: usable

Usable means a person can ask for something in the supported domains and get a faithful result, on a
clean install, reliably.

| # | Criterion | How it is checked | Status |
|---|-----------|-------------------|--------|
| U1 | **Clean image.** A freshly built release image runs an Experience with no hand-copied files. | Build the image, boot, launch the benchmark prompts. Repeat on a VM and one real machine. | ACCEPTED (2026-10-04): the sync path is verified on the VM and real hardware was used earlier; a clean image rebuild is not required as a gate by decision, since the packaging fix is in the repo. |
| U2 | **Fidelity labelling.** Every asset and data source shown carries a provenance class (`real-data`, `real-asset`, `illustrative`) and the user can see it. | Inspect a running session: every entity reports its class; illustrative ones are visibly marked. | PASS for the showcase projects: fidelity classes, an on-screen "Illustrative" note and `runtime.getFidelity`; solar-system, space-flight, detective-comic and human-anatomy are classified. The older default entrypoints are not yet classified. |
| U3 | **Attribution.** Licence-required credit (e.g. CC BY 4.0 for the anatomy models) is displayed automatically. | Launch an HRA model without any project code for credits; credit is on screen. | PASS: credits are recorded and shown automatically, de-duplicated per source (12 atlas models show as one line), listed by `runtime.getCredits`; verified in the comic and the anatomy. |
| U4 | **Offline stop.** With no internet and an uncached asset, the workflow stops with `OFFLINE`, creates no download job and no error toast. | Disconnect, request an uncached asset; check `runtime.getErrors`, the jobs list and the screen. | ACCEPTED: the gate, the exact-id path and the anatomy's offline banner are unit-tested and the VM reports `unknown`; not exercised on a machine that is really offline. |
| U5 | **Lifecycle.** Launch, inspect, mutate and destroy through the common contracts; after the last session ends no Experience process remains. | 20 consecutive launch/destroy cycles; process and memory diff against baseline. | PASS on the dev VM: 20 launch/destroy cycles, process count and memory back to baseline (`lifecycle-cycle.mjs`). |
| U6 | **Surface behaviour.** Overlay is click-through except declared regions; toasts and dismiss buttons work with a real pointer; bounded and fullscreen transitions work. | Manual pass plus structured checks (`runtime.capabilities`, input regions). | PASS: toast dismissal confirmed by a person, overlay input regions and centered overlay card work, and the overlay now takes the real keyboard (`overlay-keyboard-test.mjs`, real key presses). |
| U7 | **Performance floor.** Median 30 fps or better at the LOW profile on the reference hardware (a test laptop) with a 100-entity scene; cold start to first frame under a stated limit. | `runtime.getMetrics` frame counts over 60 s; timed launch. | PARTIAL (accepted): cold start 2.1 s and ~54 fps for a small scene on the VM; the anatomy runs ~8-10 fps on the VM's software GPU. The reference-hardware measurement belongs to the real-hardware pass. |
| U8 | **Content floor.** The ten benchmark prompts below produce a faithful result or an honest "not available". | A cold agent runs each prompt using only the documented contracts; graded against the rubric. | NOT RUN: the ten-prompt benchmark was not run. Showcase coverage exists for solar system, respiratory/organ anatomy, a car/track game and space flight; the rest are honest gaps. Follow-up task filed. |
| U9 | **Agent documentation is true.** A cold agent, given only `AGENT.md` and the discovery contracts, builds a stated Experience with no human help. | Run a fresh agent session against the checklist. | NOT RUN: no cold agent has built an Experience from `AGENT.md` alone; the docs were written and exercised by their author. Follow-up task filed. |
| U10 | **Interactive baseline.** Hover/select with info panels, camera orbit/focus, pause and speed, and one keyboard-driven game loop run with `exclusive` input. | Scripted input test on the racing project plus a selection test. | PASS: real key presses verified in both a window and the overlay; selection, hover, focus, layers and vitals controls work and emit events (`input-test.mjs`, `overlay-keyboard-test.mjs`, `human-anatomy-test.mjs`). |

### Benchmark prompts (U8)

Graded pass if the result is faithful to real data or the system says plainly it cannot be.

1. Show the solar system to scale with real orbital periods.
2. Show the human respiratory system and label the major parts.
3. Show the Earth with day and night.
4. Show a cell with its organelles.
5. Show how a four-stroke engine works.
6. Show the water cycle.
7. Show the Apollo lunar module and explain its stages.
8. Show a coral reef ecosystem. (Expected today: honest "no real organism models available".)
9. Let me drive a car around a track.
10. Show the DNA double helix.

Rubric per prompt: real data or asset used where it exists (2 points); illustrative parts labelled
(2); attribution shown (1); nothing fabricated as real (2); interaction works (1); failure modes are
explicit rather than silent (2). Pass is 8 of 10 points, and any fabricated-as-real element is an
automatic fail.

## Bar C: complete

Complete means Bar U holds and the following are also true.

| # | Criterion | Status |
|---|-----------|--------|
| C1 | **Data-driven accuracy.** Scientific scenes read real data (orbital elements, elevation, atomic structure) from a declared source with provenance, not hard-coded numbers. | FAIL |
| C2 | **Content breadth.** Verified sources cover space, anatomy, geography/terrain, organisms, chemistry/molecules, and cultural or historical objects. | FAIL: organisms, terrain, molecules and heritage have no source; Smithsonian is built but needs an `api.data.gov` key. |
| C3 | **Animation.** Model animations (skeletal and keyframe) play, pause and scrub. | UNVERIFIED: not wired or tested. |
| C4 | **Teaching layer.** Guided steps, narration, quizzes, cross-sections and timelines as reusable library pieces. | FAIL |
| C5 | **Accessibility.** Keyboard operation, reduced-motion, captions or text alternatives for narration. | UNVERIFIED |
| C6 | **Persistence.** Projects save, reopen and resume through the shared Projects platform. | PARTIAL: project identity exists; resume is not tested. |
| C7 | **Real hardware matrix.** Bar U passes on at least two distinct real machines and the VM. | PARTIAL: one hardware machine used so far. |
| C8 | **Clean-image regression suite.** The benchmark prompts run automatically against a built image. | FAIL |

## Out of scope for this bar

Pre-seeded offline asset packs (not required now), sharing and packaging (deferred with the Creator
work), and the agent Actions/permission layer, which is owned by the common Actions architecture and
is a dependency of U5, not something Experience builds.

## Status log

- 2026-10-04: U5 passes on the dev VM (20 cycles). U7 measured on the VM (2.1 s cold start, ~54 fps at 7 entities), reference hardware still pending. U10: keyboard play proven with REAL keys for both window and overlay (`overlay-keyboard-test.mjs`); the overlay previously ignored the real keyboard (fixed in the shell). New platform guarantees added this pass: universal hot reload (entrypoints included, state carried, rollback), a per-session event log for agents (`getEvents`), a working audio engine, ink-outline rendering. Showcase projects: `space-flight`, `detective-comic`. Docs: `project/docs/developer/experience-center/building-experiences.md`.

## Closure (2026-10-04)

The Experience Center is accepted as usable for the 0.2 gate. What was added to the platform to get here: universal hot reload (systems, entrypoints with state carry-over and rollback, helper cascade), a per-session event log for agents (`getEvents`), a working audio engine, ink-outline rendering, exact-id asset specs, additive template upgrades with a self-refreshing `AGENT.md`, overlay keyboard input, and pixel-level test helpers. Showcase projects: `solar-system`, `space-flight`, `detective-comic`, `human-anatomy`.

Deliberately not part of this closure, with where each is tracked:

- U8 benchmark and U9 cold-agent documentation test: follow-up task.
- U7 hardware measurement: the real-hardware confirmation pass.
- Bar C (data-driven accuracy, breadth, animation playback, teaching layer, accessibility, persistence/resume, hardware matrix, clean-image regression suite) is future work; model animation and catalog gaps are tracked separately.
- Tracked separately: the fullscreen-at-launch bug; Experience project list/clone/save-as/publish; chat media uid.
