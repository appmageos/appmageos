---
title: Building Experiences (Experience Center developer and agent guide)
description: How to build, run, observe, hot-reload and test 3D interactive Experiences (games, stories, simulations, learning scenes) on the Experience Runtime, for human developers and agents.
guide: developer
version: 1.0.0
last_updated: 2026-10-04
maturity: preview
document_stage: active
---

# Building Experiences

An **Experience** is a project: a directory of classic-script JS files assembled at runtime against the Experience SDK and
rendered with Babylon.js in an isolated WebView. The same runtime powers learning scenes, games, interactive stories and
desktop overlays. **The authoritative agent guide is `AGENT.md` at the root of every Experience project**; this page is the
map around it.

## Concepts in one minute

- **Entrypoint** (`src/entrypoints/<id>.js`): assembles a world; should be thin wiring.
- **Systems** (`src/systems/<name>.js`) and library modules: per-frame behaviour, written with the reloadable-module ABI.
- **Surface**: `bounded`, `window`, `presentation`, `fullscreen` (normal windows) or `overlay` (transparent layer over the real
  desktop) with input modes `passthrough`, `regions` and `exclusive`.
- **Asset Engine**: searches and downloads real models/textures with licence and attribution. Offline and uncached stops with
  `OFFLINE`; it never silently substitutes.
- **Fidelity**: every entity is `real-data`, `real-asset` or `illustrative`; anything invented must be labelled.
- **Runtime Bridge**: `ExperienceRuntimeRpc` (create, send requests, destroy, events) and `runtime.*` operations.

## The workflow (what an agent should do)

1. `ExperienceRuntimeRpc.getCapabilities` and `listEntryPoints`: see what exists (library, examples, surface modes, hot reload,
   events, audio rules) before writing anything.
2. Read the closest example entrypoint and `AGENT.md`. Compose from `library/` first.
3. Search real assets (`AssetEngineRpc.search`); render a placeholder and let `requireModel` swap the real one in.
4. Launch (`createSession`), inspect (`runtime.getWorldState`, `getErrors`, `getFidelity`, `getCredits`), screenshot.
5. Iterate with **hot reload**, not relaunch.
6. Read `getEvents` to learn what the user did, and respond: explain, extend, or upgrade the area they used.

## Everything hot-reloads

`runtime.reloadModule {moduleId}` is the one verb: systems (`systems/x`), the running entrypoint (`entrypoints/id`, re-mounted in
place with state carried by `serializeState`/`restoreState`, rolled back if the new mount throws) and helper modules (reload, then
the entrypoint re-mounts). A broken edit never takes the experience down. Only platform code (native shell/host, the Babylon
bundle, server RPC code) sits outside a project and needs a rebuild or sync. Proven by `tests/support/hot-reload-test.mjs`.

An Experience can't load anything from the internet: no script, model, picture, sound, font or data from another
server. Put files into the project, or name a model as an asset, which the asset engine downloads once. `data:` and
`blob:` addresses work.

## Knowing what the user did

`ExperienceRuntimeRpc.getEvents {sessionId, sinceSeq, prefix}` returns the per-session event log (last 500). The selection helper
emits `interaction.select` and `interaction.hover`; projects emit their own semantic events with `ctx.emitEvent`. A live push
topic `experience:event-out` carries the same events. An agent still has to poll or subscribe: nothing wakes it by itself.

## Sound, effects, overlays

See `AGENT.md` sections "Sound" and "Surfaces, overlays and input". Key gotchas found the hard way: audio needs the audio engine
in the bundle and a user gesture; bare `assets/...` URLs resolve against the host page, not the project; only `exclusive` input
takes the keyboard on an overlay.

## Example projects

`solar-system`, `racing`, `space-flight` (dogfight, mission, overlay keyboard), `detective-comic` (interactive story, sound,
effects, events, centered overlay card), `human-anatomy` (12 real organs, animated vitals, layers), `overlay-interactive`, `presentation`, `water-cycle`, `atom`. Each is registered with
discovery metadata in `experience.yaml`.

## Testing

`apps/system-ui-server/tests/support/`: `launch-experience.mjs` (launch, status, destroy, `--reload`), `space-flight-test.mjs`,
`space-flight-reload-test.mjs`, `detective-comic-test.mjs`, `hot-reload-test.mjs`, `overlay-keyboard-test.mjs` (real keys via the
QEMU monitor, dev VM only), `lifecycle-cycle.mjs`, `perf-measure.mjs`, `input-test.mjs`. Injected input proves logic, not that
real input, focus or sound reach the page: verify those separately.

## Real assets: exact ids and shared frames

`{type:"model", assetId}` requests one exact catalog asset (otherwise the matcher picks the best word match). When several models
belong to one coordinate frame (an atlas), load them without per-model rescaling and apply one common scale. Offline and uncached
stops with `OFFLINE`; the anatomy Experience then shows a retry banner and draws nothing in the models' place.

## Known limits

- A session created as `fullscreen` is not natively fullscreen: launch `bounded`, then switch.
- One Experience session at a time (v1).
- Heavy scenes (the anatomy has ~490 meshes) render at roughly 8 to 10 fps on the software-rendered dev VM; animation clocks use real time so rates stay correct, but smoothness needs real GPU hardware (a real-hardware measurement is still pending).
- The anatomy has no skeleton, stomach or blood vessels (no verified free model in the catalog); the large intestine comes from another atlas and is placed approximately.
- `getEvents` is poll/subscribe only.
- There is no first-class list/clone/save-as for Experience projects yet.
- Existing editable projects are never overwritten by template upgrades; new entrypoints reach an existing project only when written
  into it.
