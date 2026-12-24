---
title: AppMageOS Experience Runtime & Asset Engine
description: Frozen v1 implementation specification for an OS-native realtime 2D/3D Experience Runtime (Babylon.js/WebGL2) and content-addressed Asset Engine, giving AI agents instant-experience and persistent game-project capabilities through a normal Experience Project, Actions as lifecycle/control plane, a Runtime Bridge for live mutation, and a zero-resident Experience Host -- production default is a dynamically created WebView inside the existing appmage-desktop-shell process (Model B), with the standalone appmage-experience-host retained for fullscreen/game sessions and dev/test use.
guide: architecture
version: 1.2.0
last_updated: 2026-12-23
maturity: concept
---

# AppMageOS Experience Runtime & Asset Engine

**Status:** Freeze candidate / implementation specification
**Target:** AppMageOS 0.2+
**Primary engine:** Babylon.js on WebGL2
**Purpose:** Give AI agents an OS-native facility to instantly create, present, inspect, modify and reuse interactive 3D/2D environments and to build larger persistent games/experiences from the same architecture.

---

# 1. Product objective

AppMageOS must allow a user to ask an AI agent for an interactive experience and receive it with as little friction as possible.

Examples:

* “Show me the solar system.”
* “Explain how a jet engine works.”
* “Show me what happens when an asteroid hits Earth.”
* “Create a small racing game.”
* “Make this nighttime and add rain.”
* “Build an RTS with tanks.”
* “Create an RPG village and let me explore it.”
* “Turn this into an interactive presentation.”
* “Use this environment while recording a video.”

The system must support two workloads through the **same architecture**:

### Instant experiences

The agent should construct or extend a known environment, present it quickly, and continuously modify it while the user interacts with it.

There must be no compile/package/install cycle for ordinary environment changes.

### Persistent experience/game projects

The agent should be able to develop larger games and experiences over time using normal project files, reusable framework modules, Tasks, Documents, assets and multiple entrypoints.

The persistent project is source code and data that the agent can inspect and edit directly.

---

# 2. Fundamental architecture

The architecture is:

```text
                         USER
                           │
                           ▼
                      AI AGENT
                           │
            ┌──────────────┴───────────────┐
            │                              │
     Direct project editing          AppMage Actions
            │                        lifecycle/control
            │                              │
            └──────────────┬───────────────┘
                           ▼
                  EXPERIENCE PROJECT
                           │
                AppMage Experience SDK
                           │
        ┌──────────────────┼───────────────────┐
        │                  │                   │
   Asset Engine       Runtime Bridge      Reusable Systems
        │                  │                   │
        └──────────────────┼───────────────────┘
                           ▼
                   ENVIRONMENT ENGINE
                    Babylon.js/WebGL2
                           │
                  engine-native audio
                           │
                  Experience Surface
                     bounded/fullscreen
```

Five major subsystems are therefore required:

1. **Asset Engine**
2. **Environment/Experience Engine**
3. **AppMage Experience SDK/Framework**
4. **Realtime Runtime Bridge**
5. **Experience Actions**

The reusable **Default Environment Project** is the sixth important deliverable built on these subsystems.

---

# 3. Architectural decisions that are frozen

## 3.1 Babylon.js + WebGL2 is the v1 engine

Use full Babylon.js with WebGL2.

Do not make Babylon Lite or WebGPU a requirement for v1.

WebGPU can be revisited later if AppMageOS gains a reliable implementation and measurements justify another backend.

The AppMage APIs must not expose Babylon implementation details unnecessarily, so changing or supplementing the rendering backend later remains possible.

However, advanced environment code may access Babylon directly when required. Our abstraction must enable normal work without preventing expert use of underlying engine capabilities.

---

## 3.2 Actions are the control plane, not the environment authoring language

Do **not** express a complete environment through thousands of Actions such as:

```text
action.addSphere
action.moveObject
action.rotateObject
action.changeMaterial
```

That architecture is explicitly rejected.

Actions manage lifecycle and OS-level capabilities.

Examples:

```text
experience.ensureDefaultProject
experience.createFromTemplate
experience.launch
experience.stop
experience.present
experience.setBounds
experience.fullscreen
experience.switchEntryPoint
experience.capture

asset.search
asset.resolve
asset.download
asset.cancel
asset.status
```

Actual world/game implementation resides in project code and data.

This is particularly important because the current Automation subsystem is still intentionally restrictive: plans are single-action and execution currently admits only unpermissioned read actions.

Experience must help mature Automation, but must not turn Automation into a game scripting language.

---

# 4. Experience Project model

An Experience is a normal AppMage Project/workspace.

The agent must be able to see the project directory and directly inspect, create, edit, reorganize and delete its files subject to normal AppMage permissions.

Do **not** force source-code manipulation through Projects RPC APIs.

Projects RPC remains responsible for project metadata, Tasks, Documents, Milestones, activity and related structured project functionality.

This fits the existing architecture because Projects is already fundamentally a filesystem-backed Markdown/YAML workspace rather than an opaque database.

---

# 5. One reusable project, multiple entrypoints

An Experience Project may expose many entrypoints.

An entrypoint is **not another project**.

It is a different composition or presentation of the same reusable project modules, systems, scenes and assets.

Example:

```text
AchieRacing/
    entrypoints/
        race.js
        showroom.js
        free-drive.js
        replay.js
        cinematic.js
```

All five entrypoints can share:

* vehicles
* physics
* roads
* materials
* sounds
* weather
* cameras
* UI systems
* track data
* downloaded assets

Switching entrypoints must not duplicate those resources on disk.

This principle applies equally to educational and simulation projects:

```text
ScienceEnvironment/
    entrypoints/
        solar-system.js
        asteroid-impact.js
        gravity-demo.js
        earth-seasons.js
```

The environment evolves instead of being regenerated from scratch for every user query.

---

# 6. Default Environment Project

AppMageOS must ship a known-good **Default Environment Project**.

The authoritative template lives in the immutable OS area.

Conceptually:

```text
/usr/share/appmage/experience/templates/default/
```

The exact path may follow existing AppMageOS filesystem conventions.

On first use by a user:

```text
experience.ensureDefaultProject
```

creates an editable project derived from the system template.

After that, the user's project is reused.

Never silently overwrite user modifications when AppMageOS updates.

Template provenance must be retained.

Example:

```yaml
template:
  id: org.appmage.environment.default
  version: 0.1.0

sdk:
  version: 0.1

project:
  id: user-default-experience

entrypoints:
  default: ./src/entrypoints/default.js
```

Future template updates may be offered as migrations or selectively merged, but that is not a v1 requirement.

---

# 7. AppMage Experience Framework / SDK

This is a critical component.

Do not allow the Default Environment Project to become a collection of unrelated Babylon demos.

It must be a coherent application framework comparable in philosophy to AppBuilder: highly modular, reusable, self-documenting and predictable for agents.

Use an **object-oriented public model with composition-first implementation**.

Avoid deep inheritance trees.

The primary conceptual hierarchy is:

```text
ExperienceApplication
   │
   ├── EntryPoint
   │
   ├── World
   │     ├── Scene
   │     ├── Entity
   │     │     └── Components
   │     └── Systems
   │
   ├── Prefabs
   ├── Controllers
   ├── UI
   ├── AssetSet
   └── State
```

## 7.1 ExperienceApplication

Responsible for application lifecycle.

Conceptual interface:

```javascript
class ExperienceApplication {
    async initialize(context) {}
    async loadEntryPoint(id, options) {}
    async switchEntryPoint(id, options) {}
    async suspend() {}
    async resume() {}
    async dispose() {}
}
```

It owns no game-specific logic itself.

---

## 7.2 ExperienceContext

Every module receives a shared context.

Conceptually:

```javascript
context.engine
context.scene
context.assets
context.audio
context.input
context.events
context.state
context.runtime
context.scheduler
context.quality
```

Where necessary:

```javascript
context.babylon
```

may expose the native Babylon namespace for advanced work.

---

## 7.3 EntryPoint

An EntryPoint assembles existing modules into one runnable experience.

It should be extremely small.

A good EntryPoint imports systems and configuration rather than implementing them.

Conceptually:

```javascript
export default class RacingEntryPoint extends EntryPoint {
    async mount(ctx) {
        await this.useWorld(RacingWorld);
        this.useSystem(VehicleSystem);
        this.useSystem(LapSystem);
        this.useSystem(WeatherSystem);
        this.useController(PlayerVehicleController);
    }
}
```

Agents should normally modify an EntryPoint before altering framework internals.

---

## 7.4 World

Represents reusable world-level composition and shared state.

Examples:

* OutdoorWorld
* CityWorld
* SpaceWorld
* DungeonWorld
* StudioWorld

A World may contain or dynamically activate multiple Scenes.

---

## 7.5 Scene

A scene owns a logical/rendering section of a World.

Scenes should be loadable and unloadable independently where practical.

---

## 7.6 Entity

An Entity represents a logical object.

Examples:

* planet
* racing car
* character
* building
* tree
* projectile
* presentation screen

Entities should primarily gain functionality through Components.

---

## 7.7 Component

Reusable entity capabilities.

Examples:

```text
TransformComponent
ModelComponent
AnimationComponent
PhysicsBodyComponent
VehicleComponent
HealthComponent
InventoryComponent
DialogueComponent
InteractableComponent
AudioEmitterComponent
NavigationAgentComponent
```

Components must contain focused behavior/data and avoid unnecessary coupling to specific games.

---

## 7.8 System

Systems coordinate entities or perform world-level processing.

Examples:

```text
PhysicsSystem
AnimationSystem
WeatherSystem
NavigationSystem
VehicleSystem
CombatSystem
QuestSystem
DialogueSystem
ParticleSystem
DayNightSystem
RTSSelectionSystem
RTSCommandSystem
LapSystem
CheckpointSystem
```

Each System must expose a predictable lifecycle:

```javascript
initialize()
start()
update()
handleEvent()
serializeState()
restoreState()
dispose()
```

Not every System needs every method.

---

## 7.9 Prefab

A Prefab is a reusable parameterized composition.

Examples:

```text
SportsCar
Tree
HumanoidNPC
VillageHouse
ResourceNode
Planet
DirectionalLightRig
PresentationScreen
```

An agent should be able to instantiate a Prefab and change parameters rather than reconstructing common objects repeatedly.

---

## 7.10 Controllers

Controllers convert intent into environment behavior.

Examples:

* keyboard/gamepad vehicle controller
* third-person character controller
* RTS camera controller
* orbit camera controller
* AI opponent controller
* presentation controller

They are separate from model/entity state.

---

# 8. Proposed project structure

The Default Environment Project should establish this structure:

```text
environment/
│
├── experience.yaml
├── package.json
├── AGENT.md
│
├── src/
│   ├── application/
│   │   └── EnvironmentApplication.js
│   │
│   ├── entrypoints/
│   │   ├── default.js
│   │   ├── presentation.js
│   │   ├── solar-system.js
│   │   ├── physics-lab.js
│   │   ├── outdoor.js
│   │   ├── indoor.js
│   │   ├── city.js
│   │   ├── racing.js
│   │   ├── platformer.js
│   │   ├── strategy.js
│   │   ├── rpg.js
│   │   ├── factory.js
│   │   ├── space.js
│   │   └── virtual-studio.js
│   │
│   ├── worlds/
│   ├── scenes/
│   ├── entities/
│   ├── prefabs/
│   ├── components/
│   ├── systems/
│   ├── controllers/
│   ├── behaviours/
│   ├── ui/
│   ├── effects/
│   ├── audio/
│   ├── data/
│   └── lib/
│
├── assets/
│   └── manifest.yaml
│
├── state/
├── tests/
└── docs/
```

Files should remain small and single-purpose wherever practical.

Do not create a giant `game.js`, `scene.js` or `environment.js`.

---

# 9. Live mutation is mandatory

The environment must support changes **without restarting or reloading the complete environment** whenever technically possible.

A user may say:

> “Make it nighttime.”

> “Add three more opponents.”

> “Change that car to a truck.”

> “Make Jupiter larger.”

> “Start raining.”

These changes should appear in the running environment immediately.

Three update mechanisms are required.

## 9.1 Direct state mutation

For simple changes:

```text
entity.set
component.update
system.configure
material.update
camera.transition
asset.swap
world.emit
```

No module reload.

---

## 9.2 Scene patch

A structured patch may add/remove/change multiple live objects atomically.

---

## 9.3 Module hot replacement

When an agent changes source code, reload only the changed module/system/controller where possible.

Each reloadable module must support explicit teardown.

Conceptually:

```javascript
oldModule.serializeState()
oldModule.dispose()

newModule.initialize()
newModule.restoreState(previousState)
```

A complete environment restart should be the **last resort**, required only for incompatible boot/runtime/dependency changes.

---

# 10. Realtime Runtime Bridge

The agent must have bidirectional realtime access to a running Environment Engine just as it can inspect and control built-in AppMage applications.

This is non-negotiable.

The Runtime Bridge must support both **control** and **observation**.

## 10.1 Agent inspection

Required operations should include equivalents of:

```text
runtime.getStatus
runtime.getEntryPoint
runtime.getSceneGraph
runtime.getWorldState
runtime.listEntities
runtime.getEntity
runtime.listSystems
runtime.getSystemState
runtime.getErrors
runtime.getLogs
runtime.getMetrics
runtime.capture
```

The agent should not need a screenshot merely to determine basic state.

Structured state comes first; visual inspection supplements it.

---

## 10.2 Agent runtime control

Required operations include equivalents of:

```text
runtime.invoke
runtime.set
runtime.patch
runtime.emit
runtime.loadEntryPoint
runtime.switchEntryPoint
runtime.reloadModule
runtime.pause
runtime.resume
```

These are Runtime Bridge operations, not necessarily Automation Actions.

---

## 10.3 Runtime events

The runtime pushes machine-readable events such as:

```text
ready
entrypointLoaded
entrypointChanged
entityCreated
entityDestroyed
stateChanged
interaction
collision
gameEvent
assetRequested
assetReady
assetFailed
moduleReloaded
scriptError
performanceWarning
runtimeError
stopped
```

The agent can subscribe to these and reason from them.

---

# 11. Runtime session authorization

Do not ask the user for approval on every car movement or scene change.

Launching an agent-controlled environment should establish a **session-scoped Experience capability**.

After approval/policy evaluation, the agent can mutate that environment within the capability for the lifetime of the session.

OS-sensitive operations outside that runtime remain subject to normal AppMage permission policies.

Project source-code modification continues to use the normal filesystem/coding-agent authorization model.

---

# 12. Experience Host

**Amendment (2026-09-15): production hosting model changed after real measurement — read this before the rest of this section, which is retained as historical context and for the standalone host's retained role.**

Phase 0 built the standalone `appmage-experience-host` described below and measured it live on target hardware. It proved the architecture (all five surface modes, graceful teardown, zero-resident behavior, a working frame scheduler achieving verified 0% CPU when static) but also showed that a **second full WebKitGTK host stack** — not Babylon — is the dominant memory cost: a blank standalone host already costs ~446MB combined RSS before any Experience content loads.

Following that measurement, the **production/default hosting model is Model B**: a dynamically created, independent Experience WebView/window inside the *existing*, already-running `appmage-desktop-shell` process (the same process hosting the avatar's `system_overlay`), not a second native process. Confirmed live on target hardware (see `project/docs/architecture/research/experience-host-shared-shell-hosting-model.md` for the full comparison and `project/docs/architecture/research/experience-host-shared-shell-hosting-model-benchmark-results.md` for the Phase 0B measurements):

* the Experience WebView shares the desktop process's default `WebContext`/`NetworkSession`/`NetworkProcess` (confirmed: creating one adds <1MB to NetworkProcess RSS, no second NetworkProcess spawns);
* it retains its **own independent WebProcess** by default (WebKitGTK 6.0 has no process-pooling API; every `WebView` gets its own WebProcess unless `.related_view(...)` is used, which this does not) — this is the real script/rendering fault boundary, not a second OS process;
* it never shares a `UserContentManager`/JS global with the avatar, desktop, or any other window;
* measured incremental cost for a real tree-shaken-Babylon static scene was **≈343MB** (shared-process delta), against the standalone host's **636MB total** for the same content — a substantial, measured reduction, not an estimate;
* teardown returns shell RSS to within single-digit percent of its pre-Experience baseline, and the dedicated Experience WebProcess fully exits (confirmed via process-list diffing across repeated create/destroy cycles).

**The standalone `appmage-experience-host` binary is retained**, unmodified in role, as: (1) the fullscreen/game production hosting mode specifically (a crashing or runaway fullscreen session is the highest-risk case, and a fullscreen session already dominates the screen so the extra process overhead is proportionally cheaper there); (2) the permanent dev/test harness for Runtime Bridge and SDK work in isolation from the live desktop shell; (3) the benchmark reference the shared-process numbers above are measured against.

**One open item, not yet resolved**: static-scheduler CPU measured inside the shared-process model was ~4.5-9.9% (both bounded and overlay modes), not the clean 0.0% achieved by the same frame-scheduler code in the standalone host. This did not block adopting Model B (memory reduction is real, avatar is unaffected, WebProcess isolation holds, teardown returns near baseline, shell stability is unaffected) but needs further investigation — plausibly cross-WebProcess Wayland/compositor synchronization overhead specific to running as one of several active surfaces in one client, not present when the Experience WebView was the *only* surface on the display (the standalone-host case). Do not mark "static CPU effectively zero" as fully closed for the shared-process model until this is understood.

---

## 12.1 Standalone host (Phase 0 implementation, retained per above)

Do **not** use a complete `--app-mode` AppMage shell instance per environment if it imposes the observed ~400MB active-memory overhead.

Create a minimal dedicated Experience Host.

Conceptual binary:

```text
appmage-experience-host
```

Its responsibilities are only:

* create the required WebKitGTK/WebView rendering surface
* load the Experience bootstrap
* load Babylon.js
* connect to the Runtime Bridge
* present the requested project/entrypoint
* expose required native surface controls
* cleanly terminate

It must not initialize unrelated desktop-shell facilities.

The earlier repository investigation established that ordinary shell windows currently share substantial Desktop-mode infrastructure and that `--app-mode` provides process isolation, but our later measured overhead means Experience should use the smallest purpose-built host instead.

**Retained as of 2026-09-15 for fullscreen/game sessions, dev/test harness use, and as the benchmark reference — see §12's amendment above for the production default (Model B, shared-shell hosting) used for overlay/bounded/window/presentation sessions.**

---

# 13. Hard zero-resident requirement

This is an acceptance requirement, not an optimization target.

When there is no active Environment:

```text
NO Experience Host process
NO Experience WebView
NO Babylon runtime
NO Experience render loop
NO WebGL context
NO Experience GPU allocations
NO Experience audio context
NO loaded Experience assets
NO Experience background worker
```

Therefore:

> **Inactive Experience Runtime CPU = 0% and runtime RAM = effectively 0 MB because the process does not exist.**

The disk cache remains.

When the final environment closes:

1. dispose current systems/components
2. dispose Babylon Scene
3. dispose meshes/materials/textures/audio buffers
4. dispose Babylon Engine
5. destroy WebView
6. terminate host
7. confirm process exit

No “warm engine” resident process.

Optimize cold startup instead.

---

# 14. Surface modes

**Amendment (2026-09-15): Experience Host Surface Model.** This section defines the complete surface model. It is a core part of the Experience Runtime from v1, not a later visual-effects feature. It allows the same subsystem to power games, simulations, AI visual explanations, desktop guidance, avatars, presentations and future spatial UI.

The Experience Host is a **separate purpose-built native executable** (`appmage-experience-host`), not another mode of the existing AppMage Shell binary. It must initialize only the minimum native/WebKit infrastructure required to host Babylon.js and the Runtime Bridge, and must not initialize the normal AppMage Shell application stack.

The previously-observed ~400MB overhead applies to the full Shell/`--app-mode` path and must not be assumed to apply to this dedicated host. The dedicated host's actual RSS, startup latency and WebKit/WebProcess overhead must be measured directly. The hard zero-resident requirement (§13) still applies: when no Experience is active, no Experience Host process exists. Cold startup latency is acceptable but must be aggressively optimized and benchmarked from process spawn to first useful frame.

The Experience Host must support five surface modes:

```text
overlay
bounded
window
presentation
fullscreen
```

### Bounded mode

Environment occupies an explicit screen rectangle.

Used for:

* inline interactive answers
* simulations beside chat
* embedded presentations
* dashboards

### Window/floating mode

Normal movable/resizable Experience surface.

### Presentation mode

Large distraction-free display without necessarily becoming a game.

### Fullscreen mode

Used for:

* games
* immersive simulations
* presentations

The OS must retain an unambiguous way for the user to exit fullscreen regardless of project code.

### Overlay mode

Overlay mode creates a transparent desktop-level rendering surface capable of displaying visual content anywhere on the screen.

Example uses:

* arrows/pointers aimed at real desktop controls
* animated highlights around UI elements
* particles/effects
* thunderclouds/lightning
* floating labels
* avatars/characters
* flying objects/creatures
* temporary visual explanations
* screen-wide effects

The Babylon scene background/canvas must support transparency so only rendered objects are visible.

A single overlay surface should be capable of rendering multiple independent visual objects/effects at different positions on the screen. Do not create a native process/window for each visual object.

## 14.1 Input modes

Surface interaction must support:

```text
passthrough
regions
exclusive
```

### passthrough

The Experience surface receives no pointer input.

All mouse/touch interaction goes to the real desktop applications underneath it.

This is the default for purely visual overlays.

### regions

Only explicitly defined screen regions receive input.

Everything outside those regions remains click-through.

This should reuse or generalize the existing AppMageOS `inputRegion` / `inputRegions` native mechanism already used by the avatar overlay.

This allows, for example:

* a visible character to be draggable/clickable
* an arrow and label to remain non-interactive
* the real desktop button beneath the pointer to remain directly clickable

Input regions must be dynamically updateable while the environment is running.

### exclusive

The Experience surface owns normal input across its active surface.

Used for games and fully interactive environments.

## 14.2 Native surface controls

The Runtime Bridge/native host should expose capabilities equivalent to:

```text
surface.getMode
surface.setMode
surface.setBounds
surface.setTransparent
surface.setInputMode
surface.setInputRegions
surface.setAlwaysOnTop
surface.enterFullscreen
surface.exitFullscreen
```

Exact RPC names may follow existing AppMage conventions.

## 14.3 Dynamic transitions

Where technically practical, the same running Experience session should be able to change surface mode without restarting Babylon or reloading the Environment Project.

For example:

```text
transparent overlay object
→ bounded interactive experience
→ fullscreen game
→ bounded experience
→ overlay
```

State should be retained across these transitions.

## 14.4 Desktop-aware visual guidance

The Experience Runtime must be suitable for AI-guided desktop interaction.

Example:

User asks:

> "Show me where to change Wi-Fi."

The agent may:

1. inspect AppMageOS UI/window geometry using existing OS capabilities;
2. obtain target screen coordinates;
3. instruct the active Experience overlay to render an arrow/highlight at those coordinates;
4. keep the relevant overlay area in passthrough mode;
5. allow the user to click the actual AppMageOS UI beneath the rendered guidance.

Do not create fake replacement controls when the actual application UI can be used.

## 14.5 Surface model acceptance cases

The host architecture is not complete until all of the following can be demonstrated:

1. Render a 3D object in a bounded Experience surface.
2. Transition the same running session to fullscreen and back.
3. Render a transparent full-screen overlay.
4. Place several visual objects at independent screen locations using one host/session.
5. Render an animated pointer over a real desktop control while allowing clicks to pass through.
6. Make only one selected rendered object interactive using dynamic input regions while the rest of the overlay remains click-through.
7. Animate an object continuously across the desktop.
8. Close the final Experience and confirm the native host, WebView, Babylon runtime, audio context and GPU context are gone.

---

# 15. Audio

For v1, use **Babylon/engine-native audio only**.

Do not split ordinary Experience audio across Babylon and AppMageOS AudioEngine.

The environment may use engine audio for:

* music
* ambience
* effects
* UI sounds
* object/animation sounds
* positional/spatial sound

OS audio-policy integration, global ducking and deeper focus integration are explicitly deferred.

When the Environment Host terminates, its audio context and all audio buffers terminate with it.

---

# 16. Asset Engine

The Asset Engine is an OS service/library responsible for discovering, retrieving, validating, caching and resolving reusable content.

It must not be coupled to Babylon.

The eventual OSPortal implementation should be able to replace or augment search/catalog resolution without changing Experience projects.

---

# 17. Asset Engine responsibilities

The Asset Engine must provide:

```text
search
describe
resolve
download
cancelDownload
getDownloadStatus
getCached
getByHash
getById
getLicense
getMetadata
prepare
validate
```

The search layer should unify provider-specific data into one schema.

---

# 18. Asset metadata model

Each AssetRecord should contain at least:

```text
id
source
sourceId
name
description
type
categories[]
tags[]
license
licenseUrl/source
attribution
sourceUrl
formats[]
variants[]
downloadSize
contentHash
localStatus
localObjectId
dimensions
polygonCount
animations[]
lod[]
textureInfo
created/updated metadata where known
provenance
```

Fields may be optional when a provider does not expose them.

---

# 19. Common content-addressed cache

Assets must be reused globally instead of copied into every project.

Public/catalog assets should be stored once by content hash.

Conceptually:

```text
/var/lib/appmage/assets/
    objects/
        sha256/
            ab/
                abcdef...
    metadata/
    derived/
    thumbnails/
    indexes/
```

Exact filesystem paths may be aligned with AppMageOS conventions.

A project stores references such as:

```text
asset://sha256/<digest>
```

or stable catalog IDs:

```text
asset://kenney/nature/tree-pine-01
```

The Asset Engine resolves the reference.

If ten projects use the same tree, only one physical cached object is required.

Only root writes the store. The Asset Engine hands Root1 a file (`SharedAssetAdd`); root reads it with the caller's
rights, hashes it while copying, and stores it only under that hash (`appmage_storage_server/shared_store.py`). So
an object is what its name says, whoever added it. Objects from an older version are checked once after the update,
and one that doesn't match its name is removed and downloaded again when it is needed.

Private/user-generated assets must obey the platform resource-scope model and must not become publicly visible merely because the Asset Engine uses content addressing.

---

# 20. System-seeded assets

**Status (2026-10-03): deferred.** Pre-seeded offline asset packs are not required for 0.2. The rule
that replaces them: when an asset is not cached and the machine definitely has no internet, the
workflow **stops** with an `OFFLINE` error (`stage: "network"`) before any download job is created
(`NetworkGate.js`, driven by the platform state leaf `network.internet`; only a definite
`unavailable`/`blocked` stops, `unknown` and `degraded` still try). The built-in seed provider holds
only four primitive placeholders and is not an asset library.

Original intent, retained for when this is picked up: AppMageOS includes a **guaranteed offline
starter asset catalog**, so the user can request meaningful 3D experiences without network access.

System assets may live in an immutable seed area and be indexed alongside downloaded assets.

Do not duplicate them when cloning the Default Environment Project.

---

# 21. Asset download pipeline

All network downloads must go through the existing AppMageOS Download Manager.

Do not create a second downloader inside Experience.

Pipeline:

```text
Agent/environment requests asset
        ↓
Asset Engine searches/resolves
        ↓
provider returns download candidate
        ↓
Download Manager job created
        ↓
UI shows job/progress
        ↓
download to staging
        ↓
hash verification
        ↓
license/provenance recorded
        ↓
format validation
        ↓
normalization/optimization if required
        ↓
atomic install into common object cache
        ↓
AssetReady event
        ↓
running environment may hot-load asset
```

Downloading must never block the complete environment from appearing.

Use placeholders/default assets until richer assets are ready.

---

# 22. Asset search

For v1, search runs locally at OS level.

Do not require OSPortal.

Maintain a disk-backed searchable metadata index.

Prefer SQLite/FTS or another already-available lightweight indexed mechanism instead of loading the complete catalog into RAM.

Search should support:

* terms
* tags
* categories
* type
* license
* source
* cached-only
* animated/non-animated
* approximate size
* style where metadata permits

Optional Local AI query expansion may come later.

OSPortal can eventually host centralized ranking/indexing while preserving the same Asset Engine API.

---

# 23. Initial asset providers

**Architecture update (2026-09-16, post-implementation):** every provider
adapter described below is implemented **server-side, in OSPortal**
(its asset search service and one provider adapter per source), not in AppMageOS itself.
AppMageOS's `AssetEngineService` reaches all of them through exactly one
client (`AppMageAssetProvider.js` -> `OSPortalPublicClient.js` ->
OSPortal's public `/public/asset-search/{search,describe,resolve}`
routes) -- **OSPortal is the single authoritative federated asset source**;
AppMageOS must never grow its own direct per-provider client again. A
direct client-side `PolyHavenProvider.js` existed briefly alongside this
federated path and was removed after it caused a real, confirmed bug:
both providers exposed the same upstream Poly Haven catalog under
similar asset ids, and the direct one had no way to turn a model's
multi-file glTF (a JSON manifest + separate `.bin` buffer + texture
files, not one downloadable file) into something loadable -- it silently
returned a texture instead of a model, which the runtime's glTF loader
then rejected outright. OSPortal's `PolyHavenAdapter` is the one place
that packs a multi-file glTF into a real, self-contained `.glb` (via
`gltf-pipeline`, cached content-addressed in R2 or, in every dev
environment today since no `R2_*` credentials are configured anywhere,
local disk served back through OSPortal's own `/asset-search/object-cache/
<hash>` route). Provider status as of this update: **Poly Haven** (real,
including model support as of this pass), **Kenney** (a small
hand-curated catalog of 9 whole packs, which still resolve to a raw ZIP and are not loadable, plus
five individually resolvable Pirate Kit models -- chest, shipwreck, palm tree, sandy rocks, barrel --
extracted from the pack through the generic `zipFile` path, including re-embedding textures that sit
beside a `.glb`; the other eight packs have no per-model entries yet), **AmbientCG** (a texture is a
zip of every map; the colour map is extracted and cached), **NASA 3D Resources**, and the
anatomy-focused **HRA/HuBMAP** adapter are also live; **Smithsonian**
requires a real `api.data.gov` key and degrades to zero results until
configured; **Quaternius** remains intentionally unimplemented per its
own section below.

## Kenney

Primary source for the offline game-oriented starter library.

Kenney states that game assets published on its asset pages are CC0 and do not require attribution.

Build a provider/manifest adapter and normalize asset names/tags into the AppMage catalog.

## Poly Haven

Primary online source for high-quality models, textures and HDRIs.

Poly Haven's [asset license](https://polyhaven.com/license) states that its
assets are CC0 and may be redistributed.

Its current [public API terms and examples](https://polyhaven.com/our-api)
allow commercial use and provide structured asset metadata; products using
the live API must visibly identify Poly Haven as the asset source and use an
identifying User-Agent. The API attribution condition belongs to live API use,
not to the CC0 asset license.

Implement this correctly rather than screen-scraping.

## Quaternius

Do not bulk-preseed current Quaternius assets by default.

Its newer Quaternius Asset License permits use in products but prohibits redistribution of the raw assets themselves.

A future provider may download eligible assets on demand, while preserving exact per-asset/version licensing metadata.

Historical CC0 packs must only be bundled if the specific downloaded version's license provenance is confirmed.

---

# 24. Initial guaranteed offline asset set

**Deferred (2026-10-03).** Not required for 0.2; see section 20 for the rule that applies instead.

Create a manifest and automated acquisition/import process covering at least the following Kenney categories/packs:

### Foundation

* Prototype Kit
* Nature Kit
* Building Kit
* Furniture Kit
* Food Kit
* Blocky Characters
* Survival Kit

### City

* City Kit Roads
* City Kit Suburban
* City Kit Commercial
* City Kit Industrial

### Industrial

* Factory Kit

### Racing

* Racing Kit
* Car Kit

### Platformer

* Platformer Kit

### RTS/strategy

* Tower Defense Kit

### RPG/fantasy

* Fantasy Town Kit
* Modular Dungeon Kit
* Modular Cave Kit

### Space/science-fiction

* Space Kit
* Modular Space Kit
* Space Station Kit
* Blaster Kit

### Environment

* Skyboxes
* Light Masks

### Audio

* Impact Sounds
* Interface Sounds
* UI Audio
* RPG Audio
* Sci-fi Sounds
* Digital Audio
* Music Jingles

Also seed a deliberately small Poly Haven quality set:

* daylight outdoor HDRI
* forest/nature HDRI
* studio HDRI
* night HDRI
* asphalt material
* grass/ground material
* common wood material
* common metal material

These should use sensible game/runtime resolutions rather than downloading maximum-resolution originals.

Before final image integration, report:

```text
pack
download size
unpacked size
normalized size
asset count
duplicate hashes
```

If this starter set materially damages AppMageOS image size, do **not** silently remove content. Report the numbers and obtain an architectural amendment.

---

# 25. Project asset manifest

Each project has:

```text
assets/manifest.yaml
```

It contains references, not copies.

Example:

```yaml
assets:
  sports-car:
    ref: asset://kenney/car/sports-car-red

  road-asphalt:
    ref: asset://polyhaven/clean-asphalt
    variant: 1k

  crash:
    ref: asset://kenney/audio/impact/car-01
```

The runtime resolves these through the Asset Engine.

---

# 26. Progressive environment construction

Instant environments must follow this priority:

```text
1. Primitive/generated geometry already available
2. Guaranteed OS-seeded assets
3. Already cached downloaded assets
4. New network assets
5. AI-generated/custom assets
```

The environment should begin rendering as soon as levels 1–2 are sufficient.

Never make the user wait for an optional large download before showing something useful.

---

# 27. Reusable default entrypoints

The Default Environment Project should eventually include these known-good entrypoints.

## default

Basic empty 3D environment, lighting, camera, ground, runtime diagnostics.

## presentation

Stage/presentation scene, panels/screens, camera transitions, animation support.

## solar-system

Planets, orbital motion, camera focus, labels and simulation-speed controls.

## physics-lab

Primitives, gravity, projectiles, joints/ramps and visualization helpers.

## outdoor

Terrain, vegetation, sky, water/weather hooks and exploration camera.

## indoor

Rooms, furniture, lights, doors and object interaction.

## city

Roads, buildings, vehicles, pedestrians/placeholders and city camera.

## factory

Factory assets, conveyors/machines and process-simulation hooks.

## racing

Driveable vehicle, track, chase camera, checkpoints, laps, respawn and basic opponents.

## platformer

Character movement, jump/gravity, platforms, checkpoints, collectibles and simple enemies.

## strategy

RTS camera, unit selection, movement orders, navigation, resource/building hooks and simple opponent support.

## rpg

Third-person movement, NPCs, interaction, dialogue, inventory/quest hooks and world transitions.

## space

Ships/space assets, orbit/flight camera and space environment.

## virtual-studio

Stage, cameras, screens, lighting and animation primitives designed for future avatar/video-production integration.

These are **starting compositions**, not separate engines.

---

# 28. Reusable game systems

Do not make AI rewrite fundamental mechanics for every game.

The framework should progressively provide proven systems such as:

```text
CameraSystem
InputSystem
AnimationSystem
PhysicsSystem
NavigationSystem
CharacterController
VehicleSystem
CheckpointSystem
LapSystem
SpawnSystem
HealthSystem
CombatSystem
InventorySystem
DialogueSystem
QuestSystem
NPCSystem
RTSSelectionSystem
RTSOrderSystem
ResourceSystem
BuildingSystem
WeatherSystem
DayNightSystem
SaveStateSystem
HUDSystem
```

Do not implement every listed system before the first prototype.

But design module boundaries so these can be added without breaking existing Experience Projects.

---

# 29. Documentation — mandatory and immutable

The Experience SDK must be deeply documented because agents are expected to extend it rapidly.

Canonical immutable documentation should live with AppMageOS documentation.

The cloned project also receives a concise `AGENT.md`.

Documentation structure:

```text
experience/
├── index.md
├── architecture.md
├── lifecycle.md
├── project-structure.md
├── entrypoints.md
├── worlds-scenes-entities.md
├── components.md
├── systems.md
├── prefabs.md
├── controllers.md
├── runtime-bridge.md
├── live-editing.md
├── assets.md
├── audio.md
├── surfaces.md
├── performance.md
├── security.md
├── debugging.md
├── testing.md
└── recipes/
    ├── interactive-answer.md
    ├── presentation.md
    ├── simulation.md
    ├── racing.md
    ├── platformer.md
    ├── rts.md
    └── rpg.md
```

---

# 30. AGENT.md

`AGENT.md` must be deliberately optimized for an AI agent to read first.

It should explain:

1. what this project is
2. current SDK/template versions
3. where entrypoints live
4. where reusable modules live
5. how to inspect available systems/prefabs
6. how to search assets
7. how to run an entrypoint
8. how to query the Runtime Bridge
9. how to patch a running environment
10. how module hot reload works
11. how to inspect errors
12. performance rules
13. what **not** to rebuild

It must explicitly instruct agents:

> Inspect existing systems, prefabs, assets and entrypoints before creating new implementations.

And:

> Prefer the smallest reusable change. Do not duplicate systems or assets merely to satisfy one entrypoint.

And:

> Prefer live state mutation or module hot replacement over restarting a running environment.

---

# 31. Runtime self-description

Documentation alone is insufficient.

The Experience SDK/runtime must self-describe.

The agent should be able to ask for:

```text
runtime.capabilities
runtime.schema
runtime.modules
runtime.prefabs
runtime.systems
runtime.actions
runtime.entrypoints
runtime.assetCapabilities
```

This follows AppMageOS's broader self-documenting agent philosophy.

---

# 32. Agent integration

The built-in agent currently uses a static tool registry rather than automatically discovering Automation Actions.

Do not add dozens of hardcoded Experience tools.

Expose a small stable tool surface:

```text
actions
assets
experience_runtime
```

or equivalent existing naming conventions.

### actions

Search/describe/plan/execute OS Actions.

This should ultimately make Actions generically discoverable instead of requiring every subsystem to add permanent domain-specific tools.

### assets

Search/describe/resolve/download assets.

### experience_runtime

Inspect and control the active environment session.

Actual source development happens through normal project/filesystem/coding-agent access.

---

# 33. Actions and permissions

Experience lifecycle Actions will be among the first meaningful mutating Automation actions.

Wire Automation's mutating effects into the existing `AgentPermissionService` instead of inventing a separate permission architecture.

The repository already has a shared permission evaluator used across the built-in agent and CLI agents; reuse it.

Runtime scene changes within an approved Experience session should use the session capability described earlier rather than re-entering the Automation approval flow per mutation.

---

# 34. Safety boundary

Environment project code is powerful inside the Experience runtime but does not automatically receive OS authority.

The renderer should not expose:

* unrestricted Node/Bun
* arbitrary filesystem access
* arbitrary process execution
* arbitrary privileged RPC access
* unrestricted external network access

Project code gets its rendering/runtime APIs and explicitly granted bridges.

Asset downloads go through Asset Engine/Download Manager.

OS operations go through Actions.

Agent source-code access exists outside the renderer and is governed through existing AppMage permissions.

---

# 35. Performance rules

The environment framework must make efficient behavior the default.

Rules:

* load assets lazily
* import only modules required by the selected entrypoint
* do not load every entrypoint's assets
* reuse globally cached assets
* reuse mesh instances where appropriate
* support LOD
* use compressed runtime textures where practical
* dispose resources deterministically
* pause rendering when a surface is not visible
* stop continuous loops for static environments where feasible
* no hidden environment may continue consuming game-level GPU resources without a reason
* quality configuration must respect AppMage hardware capability tiers

The existing Local AI hardware profiler already establishes a platform precedent for machine capability tiers derived from RAM/GPU characteristics.

Experience should reuse platform capability data rather than create unrelated hardware detection.

---

# 36. Quality profiles

Support conceptual profiles:

```text
LOW
BALANCED
HIGH
CINEMATIC
```

They may control:

* render scale
* shadows
* texture resolution
* particles
* post effects
* draw distance
* LOD
* reflection quality
* antialiasing

Games normally choose an interactive profile.

Offline/video-oriented rendering may later use CINEMATIC.

---

# 37. Error and diagnostics model

The agent must never have to infer all failures visually.

Machine-readable diagnostics are required:

```text
runtime errors
module errors
asset load failures
missing references
physics failures where detectable
frame time
FPS
scene counts
mesh counts
texture counts
approximate GPU/resource pressure where available
current entrypoint
currently loaded modules
currently loaded assets
```

Provide screenshot/capture in addition to structured state.

---

# 38. Current Projects storage gap

The repository research found that current Project attachments are limited and base64/RPC-oriented, while the existing `artifacts/` directory has no general write API suitable for real game assets.

This no longer means projects need to own duplicate asset binaries.

Instead:

* shared/downloaded assets belong to Asset Engine
* Project `assets/manifest.yaml` references them
* genuinely project-private/generated source assets need an appropriate project/user-scoped storage path
* large binary content must not travel through existing 8MB base64 attachment APIs

This should be resolved without turning the Projects service into a bulk asset server.

---

# 39. Initial vertical implementation

The first implementation should prove the complete architecture rather than implement every game genre.

### Acceptance scenario A — instant environment

User:

> “Show me the solar system.”

Expected flow:

```text
Agent
→ experience.ensureDefaultProject
→ Default Environment cloned if necessary
→ launch solar-system entrypoint
→ Experience Host starts
→ Babylon initializes
→ seeded assets/primitives load
→ bounded environment appears
→ Runtime Bridge becomes available
```

Then:

> “Focus on Saturn and make the planets orbit faster.”

Expected:

```text
Agent inspects live state
→ changes runtime state
→ Saturn camera transition occurs
→ simulation speed changes
→ NO environment restart
```

Then:

> “Make the background different.”

If asset unavailable:

```text
Asset search
→ Download Manager job
→ placeholder remains active
→ asset finishes
→ AssetReady event
→ live environment swaps asset
```

Then close.

Expected:

```text
host exits
WebView destroyed
Babylon destroyed
audio destroyed
Experience CPU/RAM/GPU footprint returns to zero
```

---

# 40. Acceptance scenario B — coding/hot reload

Agent changes an existing System source file while the environment is running.

Expected:

```text
file watcher/change notification
→ runtime reloads affected module
→ old module disposes
→ relevant state retained where possible
→ new module initializes
→ environment continues
→ agent receives reload result/errors
```

No complete application reload unless technically required.

---

# 41. Acceptance scenario C — asset reuse

Project A downloads a car.

Asset Engine stores it once by content hash.

Project B requests the same car.

Expected:

```text
AssetResolver detects local object
→ no network download
→ Project B receives same AssetRef
```

No copied GLB.

---

# 42. Acceptance scenario D — racing project

User:

> “Create a small racing game.”

Expected:

```text
Agent uses existing/default Experience Project
or creates persistent game project

→ creates Tasks/Documents where useful
→ selects racing entrypoint/systems
→ uses existing VehicleSystem
→ uses existing Lap/Checkpoint systems
→ resolves track/car assets
→ launches running game
→ inspects runtime
→ iteratively modifies code/state
```

The agent must **not** implement basic vehicle/game infrastructure from scratch if the framework already contains it.

---

# 43. Proposed implementation phases

## Phase 0 — validate runtime host

Build the smallest possible Experience Host.

Measure:

* process RSS
* WebKit renderer overhead
* Babylon startup latency
* idle active-scene CPU
* basic WebGL stability

Do not use the full AppMage app-mode stack.

---

## Phase 1 — SDK skeleton + Default Environment

Implement:

* ExperienceApplication
* Context
* EntryPoint
* World
* Entity
* Component
* System
* Prefab
* basic lifecycle
* default project
* default and solar-system entrypoints

No asset network integration required yet.

---

## Phase 2 — Runtime Bridge

Implement:

* structured inspection
* runtime mutation
* event stream
* errors
* metrics
* screenshots
* entrypoint switching

Prove agent can alter a live solar system without reload.

---

## Phase 3 — live source updates

Add:

* project file monitoring
* module lifecycle
* module hot replacement
* state preservation hooks
* error rollback where practical

---

## Phase 4 — Asset Engine

Implement:

* common metadata schema
* local catalog
* content-addressed cache
* Download Manager integration
* license/provenance
* AssetReady events
* federated OSPortal providers behind `AppMageAssetProvider` (Poly Haven, ambientCG, NASA 3D,
  Smithsonian, Kenney, HRA); there is no direct client-side provider
* offline stop (`OFFLINE`) in place of a pre-seeded catalog
* project AssetRefs

---

## Phase 5 — seed offline catalog (deferred; not required for 0.2)

Import and measure the specified starter packs.

Generate:

* normalized metadata
* stable IDs
* thumbnails where useful
* duplicate hash detection
* asset search index

Seed them into the OS/common asset store.

---

## Phase 6 — Actions + generic agent integration

Implement Experience lifecycle Actions and Asset Actions.

Wire mutating Automation authorization into existing AppMage agent permission architecture.

Expose generic Action discovery/execution to the built-in agent rather than creating a growing domain-specific static tool list.

---

## Phase 7 — environment systems

Build the first reusable production-quality systems:

* presentation
* simulation
* racing
* platformer

Then:

* strategy
* RPG
* virtual studio

Each should reuse the exact same SDK/runtime/Asset Engine.

---

# 44. Explicitly deferred

Do not let these delay v1:

* WebGPU
* Babylon Lite
* avatar migration from Three.js
* AR/VR
* OSPortal-hosted asset catalog/search
* AI 3D generation service
* OS-level spatial audio integration
* multiplayer infrastructure
* game-store packaging/export
* sophisticated world editor
* full visual authoring tool
* AAA-specific production pipeline

The architecture must accommodate them later, but they are not prerequisites.

---

# 45. Implementation rules for agents

Before creating a new subsystem, inspect whether an AppMageOS equivalent already exists.

Reuse:

* existing Download Manager
* Projects/Tasks/Documents
* AgentPermissionService
* Automation plan/verification infrastructure
* existing platform hardware-capability data
* existing AppMage event/RPC transport patterns
* existing shell/surface mechanisms where suitable

Do not create parallel generic infrastructure.

Do not couple Experience project code to OSPortal.

Do not couple project source code directly to Automation internals.

Do not make Babylon APIs the public OS capability protocol.

Do not force all environment manipulation through Actions.

Do not copy shared assets into project directories.

Do not leave a resident Experience process after the last environment closes.

Do not reload the complete environment when a live mutation or module replacement can safely perform the requested change.

Do not create one giant default-environment source file.

Do not implement example demos by bypassing the SDK. Every demo must prove the framework itself.

---

# 46. Definition of success

The subsystem is successful when this interaction feels natural:

> User: “Show me how the solar system works.”

A useful interactive scene appears.

> User: “Bring Saturn closer and show me its moons.”

The existing environment changes immediately.

> User: “Now show what would happen if Earth had two moons.”

The agent extends the running simulation using the framework.

> User: “Make a little game out of this.”

The agent reuses the same project, assets and systems, adds/uses another entrypoint, and presents the result.

At no point should the user need to understand Babylon, project structure, asset providers or compilation.

And when the Experience closes:

> **there is no Experience engine left consuming CPU, RAM, GPU or audio resources.**

That is the core AppMageOS Experience Runtime contract.
