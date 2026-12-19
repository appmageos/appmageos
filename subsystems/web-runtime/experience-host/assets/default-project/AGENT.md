# AppMage Experience Project — Agent Guide

Read this file first. It is cloned into every user-editable Experience
project (via `experience.ensureDefaultProject` / a future
`experience.createProject`) so it always travels with the project.

## What this is

A normal Experience Project: a directory of classic-script JS files
(entrypoints/systems/etc.) assembled at runtime against the AppMage
Experience SDK and rendered with Babylon.js inside an isolated Experience
WebView. You edit files on disk; a running session picks up changes via
`runtime.reloadModule` (no restart) or a fresh `createSession` (full
restart) — see "How to reload a module" below.

## SDK / runtime version

- `experience.yaml`'s `template.version` records which factory template
  this project was cloned from.
- `experience.yaml`'s `sdk.version` records the Experience SDK version this
  project was written against.
- The SDK itself is versionless-in-practice right now (v1, pre-1.0) — check
  `sdk/*.js` in the runtime host for the authoritative current shape if in
  doubt; this file summarizes it but the source is the contract.

## Default workflow (start here, not from a blank scene)

```
inspect runtime capabilities   -- runtime.capabilities / .systems / .prefabs / .controllers
  -> inspect existing systems/prefabs/assets (this project's src/, AND the shared library below)
  -> reuse/combine existing library modules first
  -> write only the missing behavior
  -> launch (createSession)
  -> inspect (runtime.getWorldState/listEntities/getEntity)
  -> mutate/hot reload (runtime.invoke / runtime.set / runtime.reloadModule)
  -> verify
```

A reusable library exists at `library/` alongside every project (loaded via `ctx.loadModule("library/...")`, resolved relative to the runtime host itself, not this project) — orbits, spins, particle-ish emitters, ordered checkpoints/laps/respawn, arcade vehicle driving, camera controllers, and a set of prefabs (primitives, ground, lighting, labels, asset-backed placeholders). This list goes stale the moment a new module is added, so don't rely on it: call `runtime.systems`/`runtime.controllers`/`runtime.prefabs` on a live session for the current, authoritative list with options/purpose for each — do not start every Experience from an empty Babylon scene by hand-rolling MeshBuilder calls; compose from these first, and only write new project code for what's genuinely missing. `src/entrypoints/outdoor-scene.js` and `src/entrypoints/presentation.js` are real examples built almost entirely from the shared library.

### Surface & input control

`ctx.surface` (`sdk/surface.js`) is the one object for native window/input control: mode (`bounded|fullscreen|...`), input mode (`passthrough|regions|exclusive`), and which specific rendered objects are interactive on an otherwise click-through `overlay` surface (`ctx.surface.registerInteractive(entityId, opts)` / `bindInteractiveRegion(entity, opts)`). `runtime.capabilities`'s `surface` field self-describes what a build supports, including which mode transitions are actually live vs. require a new session — check it before assuming. Full contract: `project/docs/architecture/research/experience-runtime-bridge-codex-interface.md`.

## Directory layout

```
experience.yaml       project manifest: template provenance, entrypoint map
AGENT.md              this file
src/
  entrypoints/        one file per entrypoint (see below)
  systems/            reloadable Systems (World-level behavior)
  controllers/         reloadable Controllers (see sdk/controller.js)
  prefabs/            reusable entity-construction factories
  components/         reusable per-Entity behavior (see sdk/entity.js)
  worlds/ scenes/ entities/ behaviours/ ui/ effects/ audio/ data/ lib/
                       project-organized code/data — not framework-special,
                       just conventional places to put things so a second
                       agent/human can find them without asking
  application/         top-level app composition, if a project grows one
assets/
  manifest.yaml        this project's ASSET REFERENCES (never binary assets)
state/                 serialized Experience state snapshots
tests/                 project-specific tests
docs/                  project-specific documentation
```

Entrypoints and reloadable modules under `src/` are the two file kinds the
runtime host actually loads by convention; everything else under `src/` is
organizational, for your own and other agents' benefit.

## Entrypoints

- `src/entrypoints/<id>.js` — resolved by the fixed convention
  `{project}/src/entrypoints/{entrypointId}.js` (not yet real YAML manifest
  parsing — `experience.yaml`'s `entrypoints:` map documents intent but
  isn't consulted yet).
- Each file must set `window.__appmageEntryPointClass` to its `EntryPoint`
  subclass as its last statement — the generic runtime host reads this one
  fixed global slot after loading the script. There is no per-project
  unique name to guess.
- An `EntryPoint` implements `async mount(ctx) -> World`, may implement `async unmount(ctx)`, and may implement `serializeState(ctx)` / `restoreState(ctx, state)` so its state survives an in-place hot reload (see "Everything hot-reloads"). Camera and light
  are already created generically by the runtime host before any entrypoint
  mounts — you do not need to create a camera/light unless you want a
  non-default one.
- To create a new entrypoint: add `src/entrypoints/<id>.js` following
  `src/entrypoints/default.js` (minimal) or `src/entrypoints/solar-system.js`
  / `src/entrypoints/atom.js` (real examples using a shared reloadable
  System). Reuse `src/systems/orbital.js` or any other existing System
  before writing a new one for similar behavior.

## The reloadable-module ABI (frozen contract)

Any module you want `runtime.reloadModule` to be able to replace live
(Systems, Controllers, anything with real internal state) MUST use this
exact shape — nothing else, and no bare top-level `class`/`const`:

```js
AppMageExperience.defineModule({
  id: "systems/orbital",              // must equal the requested moduleId

  create(ctx) {                       // required — build ONE instance
    class OrbitSystem extends AppMageExperienceSDK.System { ... }
    return new OrbitSystem();
  },

  dispose(instance) {},               // optional — release resources
  serializeState(instance) {},        // optional — return plain JSON-safe data
  restoreState(instance, state) {},   // optional — throw if incompatible
});
```

Why: classic `<script>` tags share ONE global page scope. A bare top-level
`class X` is a block-scoped declaration — loading the SAME script a second
time (which reload always does) throws `Can't create duplicate variable`
and silently fails, confirmed live. Putting everything inside `create()`'s
function body sidesteps this by construction: function-scoped bindings
never collide no matter how many times the file re-executes. Do not go
back to a bare top-level `class` "just this once" — it will break the
first time this module is reloaded.

A module that will never be reloaded (an entrypoint) does not need this —
entrypoints are loaded once per session, never re-loaded in place.

## How to run an entrypoint

Not done by editing this project directly. Ask the Runtime Bridge
(`ExperienceRuntimeRpc.createSession`) to load
`{project: "<this project's absolute path>", entrypoint: "<id>", surfaceMode: "bounded"}`.
The generic runtime host resolves the entrypoint, injects the script, and
instantiates it. You do not write bootstrap/host code.

## Runtime Bridge operations

All calls are `ExperienceRuntimeRpc.sendRequest({sessionId, operation, params})`.
Read/inspect:

- `runtime.getStatus`, `runtime.getWorldState`, `runtime.listEntities`,
  `runtime.getEntity {id}`, `runtime.listSystems`, `runtime.getMetrics`,
  `runtime.getCapabilities`, `runtime.getReloadableModules`.

Control/mutate:

- `runtime.invoke {method, args}` — calls a capability the entrypoint
  registered via `ctx.registerCapability(name, fn)`. This is the generic
  extension point for project-specific actions (camera focus, sim speed,
  spawning) — never add a bespoke Runtime Bridge operation for project
  logic, register a capability instead.
- `runtime.set {key, value}` — sets `ctx.state` and invalidates the frame
  scheduler.
- `runtime.pause` / `runtime.resume`.
- `runtime.reloadModule {moduleId}` — see below.

Every pushed event (`runtime.ready`, `module.reloaded`, etc.) carries its
own `sessionId`/`entrypoint`/`runtimeGeneration` — never assume "the only
active session."

## How to inspect running entities/state

`runtime.getWorldState` returns `World.describe()`: entity count, each
entity's id/mesh-presence/position/components, and the active System
names. `runtime.getEntity {id}` returns one entity's detail. Neither ever
exposes raw Babylon objects — these are the stable AppMage representations
(`Entity.describe()`/`World.describe()`), not an internal dump.

## How to patch live state

Prefer `runtime.invoke`/`runtime.set` over restarting a session. These take
effect on the next scheduler frame (call `ctx.scheduler.invalidate()` from
any capability that changes something visible in STATIC scheduler mode, or
it won't render until something else invalidates).

## How to reload a module

1. Edit the module file on disk (it must use the `defineModule` ABI above).
2. Call `runtime.reloadModule {moduleId}` (e.g. `"systems/orbital"`) —
   `runtime.getReloadableModules` lists what's currently reloadable and its
   generation number.
3. The result is `{moduleId, systemName, previousGeneration, generation,
   stateRestored, stateIncompatible, disposeFailed}`. `stateRestored: true`
   means your edit took effect with the System's prior state intact — no
   entities were recreated, no session/WebProcess restart happened.
4. On failure (`ok: false`), the error has a structured `code`
   (`MODULE_NOT_RELOADABLE`, `MODULE_LOAD_FAILED`, `MODULE_ID_MISMATCH`,
   `MODULE_INIT_FAILED`, `STATE_CAPTURE_FAILED`, `SYSTEM_NOT_FOUND`,
   `NO_ACTIVE_WORLD`, `BAD_REQUEST`) — the PREVIOUS module keeps running
   untouched (transactional load-then-dispose: the old instance is only
   disposed after the new one successfully constructs+initializes).

Prefer this over destroying/recreating the session for any change confined
to one reloadable module.

## Asset workflow (real 3D models and textures, confirmed working end-to-end 2026-09-16)

Never build placeholder-only Experiences when a real asset would make it
better. Real 3D models and textures work now — search first, and use one
before defaulting to procedural geometry.

**Always render a primitive placeholder first, then let `requireModel()`
swap it in when ready** — never block mount() on a download:

```js
const placeholderMesh = MeshBuilder.CreateBox("item", { size: 0.5 }, ctx.scene);
placeholderMesh.material = someMat;
const itemEntity = world.addEntity(new ExperienceSDK.Entity("item", { mesh: placeholderMesh }));

// spec: { type: "model" | "texture", text?: "search phrase", tags?: [...] }
// options: { targetSize } -- the model is uniformly scaled so its longest
// dimension equals this many world units; omit it to keep the model's own
// native scale (usually wrong -- almost always pass targetSize).
ctx.assets.requireModel("item", { type: "model", text: "wooden barrel" }, itemEntity, { targetSize: 1.0 });

ctx.events.addEventListener("assetStatusChanged", (e) => {
  if (e.detail.logicalId !== "item") return;
  if (e.detail.status === "ready") {
    // Optional: re-frame the camera now that the entity's real size/bounds are known.
    cameraController.frameEntity(itemEntity, { paddingFactor: 1.8, durationSec: 0.5 });
  } else if (e.detail.status === "failed") {
    // e.detail.error = {code, message, stage, recoverable, retryable} -- always structured, never a bare string.
  }
});
```

For a texture (not a full model), use the generic `require()` with
`{type: "texture", text: "..."}` and read `resolved.localPath` in the
`onReady` callback to build a Babylon `Texture` yourself — see
`library/prefabs.js`'s asset-backed prefabs for a worked example. Use
`ctx.assets.get(logicalId)` any time to poll a requirement's current
`{status, resolvedRef, error}` instead of only reacting to the event.

`AssetSet` (`ctx.assets`) only declares requirements, tracks readiness, and
exposes the loaded runtime resource — it is not a cache or catalog. The OS
Asset Engine (a separate service, not part of this project or the Babylon
runtime) owns search/download/license/provenance/caching, federating a
real OSPortal-backed catalog (Poly Haven, ambientCG, Kenney, NASA 3D
Resources, Smithsonian, and an anatomy-focused HRA/HuBMAP source) — this
is real, live, unauthenticated content, not a stub. `assets/manifest.yaml`
records this project's requirements, not binary assets — never commit
downloaded asset bytes into a project.

**No internet means stop.** If a requirement fails with `error.code === "OFFLINE"`
(`stage: "network"`), the machine definitely has no connection and the asset is
not cached. Do not retry in a loop, do not keep launching sessions, and do not
silently substitute procedural stand-ins for something the user asked to see
accurately. Tell the user which assets are missing and that the Experience needs
a connection (or the assets cached) to be shown faithfully. The check uses the
OS platform state (`PlatformRpc.getState` -> `network.internet`) and only
refuses on a definite `unavailable`/`blocked`; `unknown` and `degraded` still try.

**Known content gaps (confirmed live, don't assume otherwise or spend time
re-checking):** no free 3D model of any specific living creature/animal
species exists in this catalog today (checked exhaustively for aquarium
fish specifically) -- Poly Haven and ambientCG are generic
objects/materials, Kenney is a small hand-verified set of game-asset packs
(vehicles/structures/props, see `KenneyCatalogAdapter.js`'s own catalog
for the current list), NASA 3D Resources is space hardware, Smithsonian
needs an API key most dev environments won't have configured, and HRA is
human anatomy only. If a search for a specific real-world creature/character
returns nothing, that's an honest, correct result -- build it procedurally
instead of retrying different phrasings.

## How to read runtime errors

- `runtime.error` (session event) — the entrypoint/World failed to mount;
  session status becomes `ERROR`. Message is whatever the thrown error's
  `.message` was.
- Every `sendRequest` failure is `{ok: false, error: {code, message}}` —
  `code` is always present and stable; match on it, not on `message` text.
- `RUNTIME_EXCEPTION` means something inside the dispatcher threw
  unexpectedly (a bug, not an expected failure mode) — treat it as a signal
  to look at the actual stack, not just retry.

## Performance / scheduler rules

- Never call `engine.runRenderLoop`/`stopRenderLoop`/`requestAnimationFrame`
  yourself — only `ExperienceFrameScheduler` may drive rendering. Call
  `ctx.scheduler.invalidate()` after any change that should be visible.
- Default scheduler mode for a `bounded` surface is `STATIC` (renders
  exactly one frame per `invalidate()`, zero idle CPU) — if your entrypoint
  needs continuous animation, set the scheduler mode explicitly rather than
  spamming `invalidate()` in a loop.
- Only assets required by the active entrypoint should consume runtime
  RAM/GPU — dispose entities/materials/textures you created when your
  World is unmounted (handled automatically for anything added via
  `world.addEntity`/`Entity.dispose()`; anything else, dispose it yourself).

## Rules

1. Inspect existing systems, prefabs, components, and assets before writing
   a new one. Duplicating an existing System/Prefab to avoid understanding
   it is worse than reusing it imperfectly.
2. Prefer composition (Entities + Components + Systems) over one-off
   bespoke logic embedded directly in an entrypoint.
3. Make the smallest reusable change. Do not duplicate an existing
   asset/system merely to satisfy one entrypoint's slightly different need
   — parameterize the existing one.
4. Prefer live mutation (`runtime.invoke`/`runtime.set`) or module hot
   reload (`runtime.reloadModule`) over destroying/recreating a session.
5. Any module meant to be reloadable MUST use `AppMageExperience.
   defineModule(...)` — never a bare top-level `class`/`const`. See "The
   reloadable-module ABI" above.

## Attribution is automatic

Do not draw licence credits yourself. The runtime records every downloaded asset's licence and shows required credit text on screen; `runtime.getCredits` lists them.

## Label what is not real

Every entity has a fidelity class. Real downloaded models are marked `real-asset` automatically. Anything you invent (stand-in shapes, made-up scale or speeds, procedural substitutes) MUST be marked `entity.setFidelity("illustrative", "what is not real")`; the runtime then shows an on-screen "Illustrative" note. Use `real-data` only for values read from a declared source. `runtime.getFidelity` reports the counts. Never present an illustrative element as real.

## Knowing what the user did (events)

An agent is not told when the user clicks something unless the project emits an event. Everything a project pushes with
`ctx.emitEvent(name, payload)` is logged per session (last 500) and readable with `ExperienceRuntimeRpc.getEvents
{sessionId, sinceSeq, prefix}` (poll with the previous `lastSeq`). `library/interaction`'s `makeSelectable` already emits
`interaction.select` and `interaction.hover` for you. For anything with meaning in your story or game, emit your own
semantic event (`comic.clue.found`, `game.score`, ...) next to the state change, and expose a `getXxxState` capability for
the current snapshot. Do not make the user narrate what they just did.

## Everything hot-reloads (there is no "needs a restart")

`runtime.reloadModule {moduleId}` is the ONE verb for changing a running Experience, whatever you are changing:

| You changed | moduleId | What happens |
|---|---|---|
| a System / per-frame behaviour | `systems/<name>` (or `library/systems/<name>`) | swapped in place, state restored via the module's `serializeState`/`restoreState` |
| the **entrypoint** (scenes, story, art, UI) | `entrypoints/<id>` | re-mounted in the SAME session; the old scene is swept clean; state carried over via the entrypoint's optional `serializeState(ctx)` / `restoreState(ctx, state)` |
| a helper module (prefabs, textures, anything loaded with `ctx.loadModule`) | its module id | reloaded, then the entrypoint re-mounts so every consumer picks it up |

It is transactional: a script that fails to load or does not define the module is rejected and nothing changes; an entrypoint whose `mount()` throws is rolled back to the previous version (`ENTRYPOINT_MOUNT_FAILED`, `rolledBack:true`). `runtime.getReloadableModules` lists every reloadable id with its kind and generation.

Rules that follow from this:
- Never tell the user a change "needs a restart" or "needs a relaunch". Edit the file, call `runtime.reloadModule`, verify.
- Put anything the player would lose on reload into the entrypoint's `serializeState`/`restoreState` (place in the story, score, inventory, settings). Keep the entrypoint wiring-only where you can; put behaviour in Systems so the common case is a cheap in-place swap.
- To improve one area for a user who just interacted with it (read `getEvents`), edit the code for that area and reload; their place and state stay.
- Genuinely outside a project (the native shell/host Rust, the Babylon bundle, server RPC code) is platform work, not project work: say so plainly and route it to a platform change, do not blame the project.

## Sound

`ctx.audio` wraps Babylon sound. It never autoplays at mount, and browsers keep audio locked until a user gesture, so start ambience from a first click/key handler as well as at mount.

```js
const base = ctx.moduleRegistry.projectPath;            // e.g. "/experience-project/default" -- USE THIS, not a bare "assets/..."
ctx.audio.play("ding", { url: `${base}/assets/sounds/ding.wav`, volume: 0.6 });
ctx.audio.play("rain", { url: `${base}/assets/sounds/rain.wav`, volume: 0.3, loop: true });   // re-calling restarts a sound
ctx.audio.stop("rain"); ctx.audio.mute(); ctx.audio.unmute();
```

- Put sound files in `assets/sounds/` of the project. Generate original sounds procedurally rather than downloading unlicensed audio (see `scripts/generate-comic-sounds.py` in the repo for a worked example).
- "A cue was requested" is not proof it played. Verify on the sound objects: `ctx.audio._sounds.get(name)` -> `isReady()` / `isPlaying`. Log your cues and expose them via a capability so tests and agents can confirm.
- Always give the user a mute control and obey `ctx.audio.mute()`.

## Surfaces, overlays and input

- `bounded` / `window` / `fullscreen` are normal windows; `overlay` is a transparent layer over the real desktop.
- A session launched directly as `fullscreen` is not natively fullscreen. Launch `bounded`, then `ctx.surface.setMode("fullscreen")` (live, no restart).
- Overlay input: `passthrough` (everything click-through), `regions` (only declared rectangles take the mouse), `exclusive` (whole surface takes mouse AND keyboard). Only `exclusive` grabs the keyboard; `regions`/`passthrough` give it back to the desktop. Keyboard shortcuts therefore need `exclusive`.
- A "centered card over the desktop" is: size the canvas and your UI to a centered rectangle, then `ctx.surface.setInputMode("regions"); ctx.surface.setInteractiveRegions([{x,y,width,height}])` so only the card is interactive. See `src/entrypoints/detective-comic.js`.
- Screen positions: project 3D points with `Vector3.Project` and convert with the canvas's `getBoundingClientRect()` (CSS pixels are not render-buffer pixels; the scale differs with device pixel ratio and quality profile).

## Example projects (read the closest one before writing)

| Entrypoint | Shows |
|---|---|
| `solar-system` | orbits, real periods, procedural textures, labels, selection + facts panel, camera follow |
| `racing` | vehicle driving, checkpoints/laps/respawn, keyboard play |
| `space-flight` | third-person flight, enemies + AI, lock-on, torpedoes, radar, mission flow, overlay keyboard; behaviour lives in the reloadable `systems/flight` |
| `detective-comic` | story/panel flow, hotspots, per-page scenes, clear-line ink look, balloons that follow speakers, sound + effects, events for agents, centered overlay card, entrypoint state hooks; per-frame behaviour in `systems/comic` |
| `human-anatomy` | many REAL models placed in one shared body frame (`{assetId}` exact specs, no per-model rescale), schematic animation driven by adjustable vitals, focus-dimming, system layers/isolate/explode, DOM labels projected from 3D, events, state-preserving reload; motion in the reloadable `systems/anatomy` |
| `overlay-interactive` | the `regions` input mode |
| `presentation` | sequenced content on a 3D screen |

## Verify like a user, not like a test hook

`runtime.invoke`/`simulateKey` prove the logic; they do NOT prove real input, focus or audio reach the page (an overlay once passed every injected-key test while ignoring the real keyboard). For anything interactive, also test with real input where the platform allows it, and screenshot at the end. In-repo tools: `tests/support/launch-experience.mjs` (launch, status, destroy, `--reload <session> --module <id>`), `overlay-keyboard-test.mjs` (real keys), `hot-reload-test.mjs`, `detective-comic-test.mjs`, `space-flight-test.mjs`.

## Exact assets, and several models in one frame

- Ask for one specific asset with `{ type: "model", assetId: "<id from AssetEngineRpc.search>" }`; the word-search matcher is for "something like this". Exact ids make a scene deterministic (the male heart, not "a heart").
- `requireModel(...)` rescales and recentres each model (right for a single prop). When several models share one coordinate frame (an anatomical atlas, a CAD assembly), use `ctx.assets.require` + `ctx.assets.loadModel` instead and keep each model's native position; apply ONE common scale to a parent node. See `src/entrypoints/human-anatomy.js` (`adoptModel`).
- Drive animation clocks (heartbeat, breathing, anything with a real-world rate) from real elapsed time, not a capped per-frame step: scenes render slowly on software GL and the body must still beat at its rate.

## Rendering checks that structural state cannot give you

A scene can report every mesh enabled, visible, with a material and inside the frustum while nothing is drawn (a disposed shared texture did exactly this). After any change to loading, reload or cleanup, check pixels: `tests/support/screen-lit.py` measures how much of a screen region is actually lit; `human-anatomy-test.mjs` shows it in a test.
