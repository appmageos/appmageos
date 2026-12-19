---
title: Experience UX/Behavior Completion (0.2)
description: Recorded Experience presentation, runtime and user-interaction policies from the September completion pass.
guide: architecture
maturity: preview
last_updated: 2026-10-21
status: implemented
version: 1.0.0
date: 2026-09-16
---

# Experience UX/Behavior Completion (0.2)

This document records the policies established by the 2026-09-16
Experience UX/behavior completion pass. It does not describe new runtime
architecture -- the Experience Host, Runtime Bridge, and Asset Engine
remain exactly as specified elsewhere (see
`environment-host-asset-engine.md` and
`experience-host-shared-shell-hosting-model.md`). This doc covers policy
and defaults layered on top of that already-frozen runtime.

## 1. Presentation policy

Every entrypoint in a project's `experience.yaml` MAY declare:

```yaml
entrypoints:
  respiratory:
    file: src/entrypoints/respiratory.js
    title: "Respiratory System"
    description: "..."
    tags: [anatomy, biology]
    category: explanatory          # object-centric | explanatory | ambient
                                    # | control-heavy | info-heavy
                                    # | immersive | game | cinematic
    preferredPresentation: overlay # explicit override -- wins outright
```

`ExperienceRuntimeService._derivePresentation(meta)` resolves the surface
mode `createSession()` uses when the caller doesn't pass `surfaceMode`
explicitly:

1. `preferredPresentation`, if declared and a recognized surface mode.
2. Otherwise `category`, mapped via a fixed, hand-maintained table:
   - `object-centric` / `explanatory` / `ambient` -> `overlay`
   - `control-heavy` / `info-heavy` -> `bounded`
   - `immersive` / `game` / `cinematic` -> `fullscreen`
3. Otherwise `bounded` (the pre-existing v1 default, unchanged for any
   entrypoint that declares neither).

An explicit `surfaceMode` argument to `createSession()` always wins over
both -- this is how an agent overrides based on user intent ("open the
factory simulator fullscreen").

The legacy `entrypoints: { id: "path/to/file.js" }` bare-string shorthand
is still fully supported (resolves to `{ title: id }`, no category/
presentation metadata, falls through to the `bounded` default).

## 2. Agent discovery: `experience.listEntryPoints`

A new read-only RPC (`ExperienceRuntimeRpc.listEntryPoints({project})`)
returns every declared entrypoint's `id`, `title`, `description`, `tags`,
`category`, and already-resolved `presentation` -- the exact list an agent
needs to pick the right entrypoint for a request like "show me the
respiratory model" without opening any project source file.

## 3. Reusable Experience identity (Projects integration)

`ensureDefaultProject()` (and any future per-project equivalent) now
registers its clone with the **existing** Projects workspace system
(`ProjectWorkspaceService.registerWorkspace()`), never a new
Experience-specific search system, per the explicit instruction not to
build one. Registration is best-effort and non-fatal: a deployment without
`ProjectWorkspaceService`, or a re-registration conflict, never blocks
Experience project creation.

Alongside registration, a `docs/entrypoints.md` document is generated
(once, at creation time -- never overwritten on a later
`ensureDefaultProject()` call, matching the project's own
never-overwrite-user-edits policy) with real YAML frontmatter
(`title`/`description`/`tags`) and one section per entrypoint. This makes
every entrypoint's metadata reachable through the Projects tool's existing
`document_search`/`document_list` operations -- an agent flow like "show
me the respiratory model again" is:

```
projects tool: workspaces           -> find the Experience project
projects tool: document_search      -> find "respiratory" in entrypoints.md
ExperienceRuntimeRpc.listEntryPoints -> confirm id + resolved presentation
ExperienceRuntimeRpc.createSession   -> launch it
```

No new discovery/search code was added for this -- only a registration
call and a generated document, both flowing through pre-existing Projects
machinery.

## 4. Runtime state vs. project persistence

**Persistent** (survives any restart, any number of relaunches): the
project directory itself -- `experience.yaml`, `src/`, `assets/manifest.
yaml`, any file a project explicitly writes under its own root. This is
ordinary filesystem state; relaunching an entrypoint always re-runs its
`mount(ctx)` from this source, deterministically, the same way loading any
program from disk does.

**Transient by default** (exists only for the life of one running
session, gone the moment that session is destroyed): World/Entity/System
in-memory state -- camera position, orbit angles, simulation time,
particle-emitter positions, anything constructed inside `mount(ctx)` or
mutated afterward via `runtime.invoke`/a capability call. **A relaunch
recreates a valid Experience from persistent project state -- it does
NOT resume at the exact previous simulation frame.** No code in this
runtime claims otherwise; `ExperienceApplication.loadEntryPoint()` always
calls `mount(ctx)` fresh.

**The one exception, and it is opt-in per-System, not automatic**:
`System.serializeState()`/`restoreState()` (see `sdk/world.js`) exist for
`runtime.reloadModule`'s hot-reload path -- when a project explicitly
marks a system's state as `stateSerializable: true` (see
`library/manifest.js`), a **hot reload of that one module, within the
SAME still-running session**, preserves its state across the reload. This
is deliberately narrower than "session persistence": it only ever applies
across a module reload inside one live session, never across
`destroySession`/`createSession`, and never automatically -- a system that
doesn't implement `serializeState()`/`restoreState()` (most don't) simply
loses its in-memory state on reload, which is correct, not a bug.

A project that genuinely wants cross-session persistence (e.g. "remember
which stage the presentation was on") must implement it itself by writing
to its own project directory (e.g. a small JSON file under the project
root) and reading it back in `mount(ctx)` -- there is no framework-level
automatic session-state persistence, and this document does not claim
there is one.

## 5. Presentation presets and input defaults

- **Overlay**: `library/presets/overlay-scene` (new) gives a transparent
  world background, tasteful 3-point key/fill/rim lighting, and automatic
  camera framing (via `library/controllers/orbit-camera`'s
  `frameWorldBounds`) in one call. Input defaults to `passthrough`
  (already the case per `sdk/surface.js`'s `ExperienceContext.isOverlay`
  default) -- only entities explicitly registered via
  `ctx.surface.registerInteractive()` become clickable.
- **Bounded/window**: normal application interaction (`exclusive` input,
  already the existing default for non-overlay surfaces).
- **Fullscreen**: exclusive interaction; the existing native
  `surface.exitFullscreen`/`setMode("bounded")` path (see `sdk/surface.
  js`) remains the escape path -- no new mechanism was added, since one
  already existed.

Input mode remains visible live via `ctx.surface.getInputMode()` /
`runtime.capabilities` (unchanged from the existing Runtime Bridge
surface).

## 6. Automatic framing

`library/controllers/orbit-camera` (extended, not duplicated) now exposes
`frameEntity(entity, opts)`, `frameGroup(entities, opts)`, and
`frameWorldBounds(world, opts)`, all built on real Babylon bounding-box
math (`mesh.getBoundingInfo()`, combined across meshes, padded by
`paddingFactor`). No project needs to hand-guess camera coordinates for a
new Experience.

## 7. Rich defaults added this pass

- `library/interaction` (new): `makeSelectable(entity, {onSelect, onHover,
  highlightColor})` -- click/hover selection using only already-bundled
  Babylon primitives (`ActionManager`/`ExecuteCodeAction`).
- `sdk/audio.js` / `ctx.audio` (new): sound cue playback
  (`play(id, {url, volume, loop, spatial, entity})`) with an enforced
  no-autoplay-at-construction, master-volume, mute/unmute policy. See its
  own header for the full audio-etiquette contract. An Experience that
  never calls `ctx.audio.play()` produces zero sound, by construction.

## 8. Model loading (updated 2026-10-03)

The gap this section originally recorded is closed. Real glTF/GLB loading works:
`AssetSet.loadModel()` loads the container and **adds it to the scene**
(`container.addAllToScene()`; without it every mesh reads back correctly yet nothing is drawn),
and `Entity.attachModel()` normalizes size, forces double-sided rendering and treats glTF's default
fully-metallic PBR material as an ordinary lit surface. `library/prefabs#Tree`/`#Building` call
`applyRealModel` and swap in the first matching model. How faithful a result is now depends on catalog
coverage (there are no living-creature, terrain or molecule models), not on the loader. See
`experience-center-completion-bar.md` for what remains.
