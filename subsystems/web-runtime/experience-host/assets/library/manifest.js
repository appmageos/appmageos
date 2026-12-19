// Reusable library self-description (Phase 4, item 6). Hand-authored,
// concise, agent-facing metadata for every reusable module -- NOT a
// generic source-introspection mechanism (deliberately: a short curated
// description an agent can read in one shot beats requiring it to open
// every module's source file before composing a world). Exposed via
// runtime.capabilities/modules/systems/prefabs/controllers -- see
// experience-runtime.html's dispatcher.
//
// Keep this in sync by hand when a library module's id/purpose/options
// change -- it's documentation, not derived data, so nothing enforces
// that automatically today.
window.AppMageLibraryManifest = {
  systems: [
    {
      id: "library/systems/orbital", purpose: "Moves registered entities along independent circular orbits around the World origin.",
      options: { radius: "number", speed: "number (rad/s)", angle: "number? (rad, default random)", tilt: "number? (rad, default 0)" },
      methods: ["registerOrbit(entityId, opts)", "unregisterOrbit(entityId)"],
      stateSerializable: true,
    },
    {
      id: "library/systems/spin", purpose: "Continuous self-rotation for a registered entity, independent of any orbit.",
      options: { axis: '"x"|"y"|"z" (default "y")', speed: "number (rad/s)" },
      methods: ["registerSpin(entityId, opts)", "unregisterSpin(entityId)"],
      stateSerializable: true,
    },
    {
      id: "library/systems/emitter", purpose: "Minimal particle-ish emitter: spawns small meshes at a rate, moves them along a velocity vector, recycles after a lifetime. Covers rising/falling drifting-object effects (vapor, rain, sparks, smoke) without a real Babylon ParticleSystem.",
      options: { origin: "[x,y,z]", velocity: "[x,y,z] units/s", lifetimeSec: "number", rate: "number particles/s", maxParticles: "number", size: "number? (default 0.06)", color: "[r,g,b]? (default light blue)", jitter: "number? (default 0)" },
      methods: ["createEmitter(id, opts)", "setActive(id, bool)", "removeEmitter(id)"],
      stateSerializable: "config only, not in-flight particle positions (documented simplification)",
    },
    {
      id: "library/systems/checkpoint", purpose: "Ordered checkpoint-sequence tracking for any number of racers. Generic (races, obstacle courses, guided routes, training).",
      methods: ["defineCourse(racerId, entityId, checkpoints)", "reset(racerId)", "getStatus(racerId)", "drainCompletions()"],
      stateSerializable: true,
    },
    {
      id: "library/systems/lap", purpose: "Lap counting/timing/race-completion, composed on top of library/systems/checkpoint (looked up live via world.systems, never a stored reference -- independently hot-reloadable).",
      methods: ["registerRacer(racerId, {totalLaps})", "reset(racerId)", "getStatus(racerId)"],
      stateSerializable: true,
    },
    {
      id: "library/systems/respawn", purpose: "Generic spawn/respawn: fixed spawn points or (optionally, via CheckpointSystem) last-valid-checkpoint, with an optional frame-driven delay. Not racing-specific.",
      methods: ["registerSpawnPoint(id, position, headingRad)", "registerRacer(racerId, {entityId, controllerName, defaultSpawnPointId})", "respawn(racerId, {mode, spawnPointId, delaySec})"],
      stateSerializable: true,
    },
    {
      id: "library/systems/path-motion", purpose: "Moves a registered entity along an ordered sequence of waypoints at a constant speed (straight-line segments, not circular like orbital). Generic (conveyors, guided tours, elevators, patrol paths, delivery routes) -- poll-based status (getStatus), not callback-based, so its state stays plainly serializable for hot reload.",
      options: { waypoints: "[x,y,z][] (>=2)", speed: "number units/s", loop: "boolean? (default false -- stops at the last waypoint)", startPaused: "boolean? (default false)" },
      methods: ["registerRoute(entityId, waypoints, opts)", "unregisterRoute(entityId)", "setPaused(entityId, bool)", "setPausedAll(bool)", "setSpeed(entityId, v)", "setSpeedAll(v)", "getStatus(entityId)", "listEntityIds()"],
      stateSerializable: true,
    },
  ],
  helpers: [
    {
      id: "library/procedural-textures", purpose: "Procedural canvas textures for space scenes: planet surfaces (sun, mercury, venus, earth, mars, jupiter, saturn) and a starfield dome texture. Illustrative stand-ins -- mark entities using them with setFidelity('illustrative', ...).",
      methods: ["planet(kind, w?, h?)", "starfield({seed?, stars?, w?, h?})", "kinds"],
      stateSerializable: false,
    },
  ],
  controllers: [
    {
      id: "library/controllers/orbit-camera", purpose: "Smoothly transitions the scene's ArcRotateCamera to focus a given entity, or (2026-09-16 UX pass, item 10) automatically frames a single entity/a group/the whole live World using real bounding-box math -- no more hand-guessing camera coordinates.",
      methods: ["focus(entity, radius?, durationSec?)", "frameEntity(entity, {paddingFactor?, durationSec?})", "frameGroup(entities, {paddingFactor?, durationSec?})", "frameWorldBounds(world, {paddingFactor?, durationSec?})"],
      usage: "install into world.systems (world.installSystem) so update(dt) ticks automatically, or tick it manually",
      stateSerializable: false,
    },
    {
      id: "library/presets/overlay-scene", purpose: "2026-09-16 UX pass, item 2: standard overlay presentation preset -- transparent world background, tasteful 3-point key/fill/rim lighting, and automatic camera framing (via orbit-camera's frameWorldBounds), so an overlay Experience looks right against arbitrary bright/dark desktop content without each project re-deriving it.",
      methods: ["apply(world, {cameraController?, paddingFactor?})"],
      usage: "call once from mount(ctx), after the World's entities are added",
      stateSerializable: false,
    },
    {
      id: "library/controllers/presentation", purpose: "Sequences an ordered list of caller-defined 'slide' records (next/prev/goto) and fires onSlideChange.",
      constructorArgs: ["slides: any[]"],
      methods: ["next()", "prev()", "goto(index)"],
      stateSerializable: true,
    },
    {
      id: "library/controllers/vehicle", purpose: "Deterministic arcade ground-vehicle driving (accel/brake/steer/friction), decoupled from any input device -- only setThrottle/setSteering/setBrake/reset(). Suitable for keyboard, gamepad, AI agent, or scripted-opponent control without any change to this controller.",
      constructorArgs: ["params?: {maxSpeed, reverseMaxSpeed, acceleration, brakingForce, friction, turnRate}"],
      methods: ["setThrottle(v)", "setSteering(v)", "setBrake(v)", "reset(position, headingRad)", "getState()"],
      stateSerializable: true,
    },
    {
      id: "library/controllers/chase-camera", purpose: "Camera trailing a tracked entity's facing direction by a fixed offset, smoothed. Not vehicle-specific.",
      methods: ["track(entity, {distance, height, smoothing})", "untrack()"],
      stateSerializable: false,
    },
  ],
  modules: [
    {
      id: "library/interaction", purpose: "2026-09-16 UX pass, item 3: click/hover selection as an easy default -- makeSelectable(entity) wires pointer-over/out highlight and pointer-pick selection using already-bundled ActionManager, no new Babylon subsystem.",
      methods: ["makeSelectable(entity, {onSelect?, onHover?, highlightColor?})", "unmakeSelectable(entity)"],
      stateSerializable: false,
    },
  ],
  prefabs: [
    { id: "library/prefabs#PrimitiveObject", purpose: "One primitive mesh (box/sphere/cylinder/cone) with a flat-color material.", options: { shape: "string", size: "number", color: "[r,g,b]", position: "[x,y,z]" } },
    { id: "library/prefabs#EnvironmentGround", purpose: "A large flat ground plane.", options: { size: "number", color: "[r,g,b]" } },
    { id: "library/prefabs#LightRig", purpose: "One ambient + one point light -- reasonable default lighting. Returns raw light handles, not an Entity.", options: { ambientIntensity: "number", keyIntensity: "number", keyPosition: "[x,y,z]" } },
    { id: "library/prefabs#PresentationScreen", purpose: "A flat panel entity for a presentation/label surface -- caller owns content rendering.", options: { width: "number", height: "number", position: "[x,y,z]", color: "[r,g,b]" } },
    { id: "library/prefabs#Label", purpose: "A billboard plane with real rendered text (DynamicTexture, not the GUI module). entity.setText(newText) updates it in place.", options: { text: "string", width: "number", height: "number", fontSize: "number", color: "string", background: "string", position: "[x,y,z]", billboard: "boolean? (default true)" } },
    { id: "library/prefabs#Tree", purpose: "Placeholder tree, asset-backed (generic {type:model, tags:[tree,plant]} requirement, no baked provider/asset id).", options: { style: "string", position: "[x,y,z]" }, assetBacked: true },
    { id: "library/prefabs#Building", purpose: "Placeholder building, asset-backed.", options: { style: "string", position: "[x,y,z]" }, assetBacked: true },
    { id: "library/prefabs#Planet", purpose: "Sphere placeholder that hot-swaps a real texture when a matching asset resolves.", options: { radius: "number", color: "[r,g,b]", textureTags: "string[]?", position: "[x,y,z]" }, assetBacked: true },
    { id: "library/prefabs#Vehicle", purpose: "Box-placeholder vehicle body that genuinely swaps its mesh geometry when a matching asset resolves, preserving the Entity's identity/transform (proven with the seed 'vehicle-car' asset).", options: { style: "string", color: "[r,g,b]", position: "[x,y,z]" }, assetBacked: true },
    { id: "library/prefabs#Checkpoint", purpose: "Flat marker disc for visually placing a library/systems/checkpoint course point -- purely visual, independent of the actual detection radius.", options: { radius: "number", color: "[r,g,b]", position: "[x,y,z]" } },
  ],
};
