import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { bootHarness, experienceHostRoot, readAsset } from "./helpers/experience-harness.js";

/** Loads only sdk/surface.js into a bare vm context -- for unit tests that don't need the full Babylon/entrypoint harness. */
function createSurfaceOnlyVm() {
  const context = { console };
  context.window = context;
  const vmContext = vm.createContext(context);
  vm.runInContext(readAsset(path.join("sdk", "surface.js")), vmContext, { filename: "surface.js" });
  return { context, vmContext };
}

// Regression coverage for the six-plus compounding native/client rendering
// bugs found live on real test hardware 2026-09-15 (surface-mode/background/
// WebGPU/loader-overlay/settle-window/chase-camera), the "regions" input
// mode SDK wiring, and the live bounded<->fullscreen mode transition added
// the same investigation. Bugs that need a real WebKitGTK/gtk4-layer-shell
// compositor round trip (does the pixel actually reach the screen) are
// NOT re-provable here -- those were verified manually against the test laptop
// dev instance (pixel readback + user visual confirmation) and are called
// out explicitly below rather than faked as unit coverage. What IS
// checked here: the exact structural conditions that caused each bug, so
// a future refactor that reintroduces one of them fails loudly.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const bridgeClientSrc = fs.readFileSync(
  path.resolve(__dirname, "../src/client/core/ExperienceRuntimeBridge.js"), "utf8",
);
const desktopRsSrc = fs.readFileSync(
  path.resolve(__dirname, "../../../shell/src/desktop.rs"), "utf8",
);
const viewProfileSrc = fs.readFileSync(
  path.resolve(__dirname, "../../../shell/src/view_profile.rs"), "utf8",
);
const checkpointSrc = fs.readFileSync(
  path.join(experienceHostRoot, "library/systems/checkpoint.js"), "utf8",
);
const chaseCameraSrc = fs.readFileSync(
  path.join(experienceHostRoot, "library/controllers/chase-camera.js"), "utf8",
);

// ---- Source-level invariants (need the real native/client source; not
// meaningfully expressible as a dynamic Node-only test) ----

test("client: only \"overlay\" and \"fullscreen\" get layer-shell geometry -- everything else is a real toplevel", () => {
  assert.match(bridgeClientSrc, /const isOverlaySurface = surfaceMode === "overlay";/);
  assert.match(bridgeClientSrc, /const useLayerShellGeometry = isOverlaySurface \|\| surfaceMode === "fullscreen";/);
  assert.match(bridgeClientSrc, /layer: useLayerShellGeometry \? "overlay" : "toplevel"/);
});

test("client: non-overlay Experience windows get an opaque background, not the native transparent default", () => {
  assert.match(bridgeClientSrc, /backgroundColor: isOverlaySurface \? "transparent" : "black"/);
});

test("client: overlay Experience windows default to keyboardMode \"none\"", () => {
  assert.match(bridgeClientSrc, /\.\.\.\(isOverlaySurface \? \{ keyboardMode: "none" \} : \{\}\)/);
});

test("native: Experience windows are excluded from the generic \"Opening application...\" loader overlay", () => {
  assert.match(desktopRsSrc, /!is_layer_shell && !is_experience/);
});

test("native: WebGPU is force-disabled for Experience windows specifically", () => {
  assert.match(desktopRsSrc, /if is_experience \{ crate::view_profile::Profile::Experience \}/);
  assert.match(viewProfileSrc, /features\(settings, &\["WebGPU"\], profile != Profile::Experience\);/);
});

test("checkpoint system: invalid-sequence check only looks AHEAD of the current checkpoint, not every other one", () => {
  // The original bug: checking every checkpoint except currentIndex flagged
  // "invalid" every frame the vehicle was still inside the just-passed
  // checkpoint's own radius (still counts as "behind" it under a naive
  // check). Fixed range must start strictly after currentIndex.
  assert.match(checkpointSrc, /for \s*\(\s*let i = r\.currentIndex \+ 1;\s*i < r\.checkpoints\.length;\s*i\+\+\s*\)/);
});

test("chase camera: never calls setPosition() -- only touches .target/.radius, matching orbit-camera's proven-safe pattern", () => {
  // ArcRotateCamera recomputes .position from alpha/beta/radius/target every
  // frame; calling setPosition() in the same frame produced a degenerate
  // view matrix (zero visible geometry despite correct continuous
  // rendering and zero JS errors) -- confirmed live 2026-09-15. Strip
  // comments first so the header's own explanation of the bug (which
  // mentions "setPosition(...)" in prose) doesn't false-positive.
  const codeOnly = chaseCameraSrc.replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(codeOnly, /\.setPosition\(/);
});

// ---- Dynamic behavior (real experience-runtime.html + sdk/*.js, via the
// shared Node vm harness) ----

const TRIVIAL_ENTRYPOINT = `
  class MainEntryPoint extends AppMageExperienceSDK.EntryPoint {
    async mount(ctx) {
      const world = new AppMageExperienceSDK.World(ctx);
      world.addEntity(new AppMageExperienceSDK.Entity("thing", { mesh: null }));
      return world;
    }
  }
  window.__appmageEntryPointClass = MainEntryPoint;
`;

test("overlay session: boots with input mode passthrough by default (no keyboard/mouse grab)", async () => {
  const { nativeMessages } = await bootHarness({
    entrypointSource: TRIVIAL_ENTRYPOINT,
    locationSearch: "?project=test-project&entrypoint=main&mode=overlay&session=session-1",
  });
  assert.ok(nativeMessages.some((m) => m.op === "surface.setInputMode" && m.mode === "passthrough"));
  // the overlay boot assigns a transparent Color4 clear colour and later clones it: the boot must actually reach ready, not fail
  assert.ok(nativeMessages.some((m) => m.op === "runtime.ready"), "the overlay session reached runtime.ready");
  assert.ok(!nativeMessages.some((m) => m.op === "runtime.error"), "the overlay boot reported no runtime error");
});

test("bounded session: does NOT set input mode at boot (no passthrough call for a non-overlay surface)", async () => {
  const { nativeMessages } = await bootHarness({ entrypointSource: TRIVIAL_ENTRYPOINT });
  assert.ok(!nativeMessages.some((m) => m.op === "surface.setInputMode"));
});

test("boot's settle-window does not clobber a scheduler mode the entrypoint explicitly set", async () => {
  const entrypointSource = `
    class MainEntryPoint extends AppMageExperienceSDK.EntryPoint {
      async mount(ctx) {
        ctx.scheduler.setMode(AppMageFrameScheduler.FrameSchedulerMode.ANIMATED);
        ctx.registerCapability("getSchedulerMode", () => ctx.scheduler.mode);
        const world = new AppMageExperienceSDK.World(ctx);
        return world;
      }
    }
    window.__appmageEntryPointClass = MainEntryPoint;
  `;
  const { dispatch } = await bootHarness({ entrypointSource });
  // Default settle window is scheduler.settleMs (400) + 100 -- wait past it
  // and confirm the mode is still ANIMATED, not reverted to the boot-time
  // default (STATIC for a non-overlay surface).
  await new Promise((resolve) => setTimeout(resolve, 650));
  const res = JSON.parse(await dispatch({ requestId: "r1", sessionId: "session-1", operation: "runtime.invoke", params: { method: "getSchedulerMode" } }));
  assert.equal(res.ok, true);
  assert.equal(res.result, "animated");
});

test("runtime.capabilities exposes surface self-description with the real supported modes/input-modes", async () => {
  const { dispatch } = await bootHarness({ entrypointSource: TRIVIAL_ENTRYPOINT });
  const res = JSON.parse(await dispatch({ requestId: "r1", sessionId: "session-1", operation: "runtime.capabilities", params: {} }));
  assert.equal(res.ok, true);
  assert.deepEqual(res.result.surface.supportedModes, ["overlay", "bounded", "window", "presentation", "fullscreen"]);
  assert.deepEqual(res.result.surface.supportedInputModes, ["passthrough", "regions", "exclusive"]);
  assert.equal(res.result.surface.mode, "bounded");
});

test("ExperienceSurface.setMode: bounded<->fullscreen is a live transition (posts surface.enterFullscreen/exitFullscreen, no new session)", async () => {
  const entrypointSource = `
    class MainEntryPoint extends AppMageExperienceSDK.EntryPoint {
      async mount(ctx) {
        ctx.registerCapability("goFullscreen", () => ctx.surface.setMode("fullscreen"));
        ctx.registerCapability("goBounded", () => ctx.surface.setMode("bounded"));
        const world = new AppMageExperienceSDK.World(ctx);
        world.addEntity(new AppMageExperienceSDK.Entity("thing", { mesh: null }));
        return world;
      }
    }
    window.__appmageEntryPointClass = MainEntryPoint;
  `;
  const { dispatch, nativeMessages } = await bootHarness({ entrypointSource });

  let res = JSON.parse(await dispatch({ requestId: "r1", sessionId: "session-1", operation: "runtime.invoke", params: { method: "goFullscreen" } }));
  assert.equal(res.ok, true);
  assert.equal(res.result, true);
  assert.ok(nativeMessages.some((m) => m.op === "surface.enterFullscreen"));

  res = JSON.parse(await dispatch({ requestId: "r2", sessionId: "session-1", operation: "runtime.invoke", params: { method: "goBounded" } }));
  assert.equal(res.ok, true);
  assert.ok(nativeMessages.some((m) => m.op === "surface.exitFullscreen"));

  // Same session throughout -- no destroySession/createSession round trip,
  // matching the live-hardware verification (entity count/session status
  // unchanged across the transition).
  const world = JSON.parse(await dispatch({ requestId: "r3", sessionId: "session-1", operation: "runtime.listEntities", params: {} }));
  assert.equal(world.ok, true);
  assert.deepEqual(world.result, ["thing"]);
});

test("ExperienceSurface.setMode: overlay<->toplevel is rejected (not a live transition) and posts no native op", () => {
  const vm = createSurfaceOnlyVm();
  const posted = [];
  const ctx = { isOverlay: true, _postNativeOp: (op, payload) => posted.push({ op, payload }), _settleAfterGeometryChange: () => {} };
  const surface = new vm.context.window.AppMageExperienceSDK.ExperienceSurface(ctx);
  assert.equal(surface.getMode(), "overlay");
  const ok = surface.setMode("bounded");
  assert.equal(ok, false);
  assert.equal(surface.getMode(), "overlay");
  assert.deepEqual(posted, []);
});

test("ExperienceSurface.setMode: an unsupported transition is recorded through ExperienceContext.recordError, bounded, with no raw console and no native op", async () => {
  const entrypointSource = `
    class MainEntryPoint extends AppMageExperienceSDK.EntryPoint {
      async mount(ctx) {
        ctx.registerCapability("toOverlay", () => ctx.surface.setMode("overlay"));
        ctx.registerCapability("toOddMode", () => ctx.surface.setMode("x".repeat(500)));
        ctx.registerCapability("goFullscreen", () => ctx.surface.setMode("fullscreen"));
        const world = new AppMageExperienceSDK.World(ctx);
        world.addEntity(new AppMageExperienceSDK.Entity("thing", { mesh: null }));
        return world;
      }
    }
    window.__appmageEntryPointClass = MainEntryPoint;
  `;
  const { dispatch, nativeMessages } = await bootHarness({ entrypointSource });
  const consoleCalls = [];
  const original = { warn: console.warn, log: console.log, error: console.error };
  console.warn = (...args) => consoleCalls.push(["warn", ...args]);
  console.log = (...args) => consoleCalls.push(["log", ...args]);
  console.error = (...args) => consoleCalls.push(["error", ...args]);
  let refused;
  let bounded;
  let errors;
  const nativeBefore = nativeMessages.length;
  try {
    refused = JSON.parse(await dispatch({ requestId: "u1", sessionId: "session-1", operation: "runtime.invoke", params: { method: "toOverlay" } }));
    bounded = JSON.parse(await dispatch({ requestId: "u2", sessionId: "session-1", operation: "runtime.invoke", params: { method: "toOddMode" } }));
    errors = JSON.parse(await dispatch({ requestId: "u3", sessionId: "session-1", operation: "runtime.getErrors", params: {} }));
  } finally { Object.assign(console, original); }
  assert.equal(refused.ok, true);
  assert.equal(refused.result, false, "setMode still returns false");
  assert.equal(bounded.result, false);
  assert.equal(nativeMessages.length, nativeBefore, "no native operation is posted for an unsupported transition");
  assert.deepEqual(consoleCalls.filter(call => /setMode|not a live transition/u.test(JSON.stringify(call))), [], "no raw console diagnostic");
  const records = errors.result.filter(item => item.code === "SURFACE_MODE_TRANSITION_UNSUPPORTED");
  assert.equal(records.length, 2, "each refused transition is available from the existing getErrors aggregate");
  assert.equal(records[0].operation, "surface.setMode");
  assert.equal(records[0].stage, "surface");
  assert.deepEqual(records[0].details, { from: "bounded", to: "overlay" });
  assert.ok(records[0].message.length < 200, "the message is a fixed bounded diagnostic");
  assert.equal(records[1].details.to.length, 32, "caller supplied mode text is bounded");
  // an ordinary supported transition after the refusals is unchanged: it posts the native op and records no new error
  const ok = JSON.parse(await dispatch({ requestId: "u4", sessionId: "session-1", operation: "runtime.invoke", params: { method: "goFullscreen" } }));
  assert.equal(ok.result, true);
  assert.ok(nativeMessages.some(message => message.op === "surface.enterFullscreen"));
  const after = JSON.parse(await dispatch({ requestId: "u5", sessionId: "session-1", operation: "runtime.getErrors", params: {} }));
  assert.equal(after.result.filter(item => item.code === "SURFACE_MODE_TRANSITION_UNSUPPORTED").length, 2, "the supported transition recorded nothing");
});
