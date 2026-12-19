import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootHarness } from "./helpers/experience-harness.js";

// Regression coverage for the 2026-09-15 bug where making
// `window.__appmageRuntimeDispatch` `async` (required for runtime.
// reloadModule's await-based lifecycle) broke EVERY Runtime Bridge
// operation, not just reload: WebKitGTK's `evaluate_javascript` cannot
// marshal a returned Promise and failed with "Unsupported result type" for
// every op, confirmed live on a test laptop. The native fix (desktop.rs switching
// the "experience_request" relay to `call_async_javascript_function`,
// which WebKitGTK actually awaits) is covered structurally below since a
// real WebKit round trip isn't feasible outside a GUI environment; the JS
// dispatcher's own logic is covered behaviorally by loading and executing
// the REAL experience-runtime.html inline script (not a reimplementation)
// against a minimal Babylon/DOM-free harness.
//
// NOT covered here (needs a real WebKitGTK renderer, out of scope for a
// Node-only regression test): renderer teardown while a
// call_async_javascript_function request is still pending. Guard that
// manually if experience_bridge.rs/desktop.rs's async relay path changes.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const shellSrc = path.resolve(__dirname, "../../../shell/src/desktop.rs");

test("desktop.rs relays experience_request through call_async_javascript_function, not evaluate_javascript", () => {
  const source = fs.readFileSync(shellSrc, "utf8");
  const handlerStart = source.indexOf('"experience_request" =>');
  assert.notEqual(handlerStart, -1, "experience_request handler not found");
  const handlerEnd = source.indexOf('"set_memory_pressure" =>');
  const handlerBody = source.slice(handlerStart, handlerEnd);
  assert.match(handlerBody, /target_webview\.call_async_javascript_function\(/);
  assert.doesNotMatch(handlerBody, /target_webview\.evaluate_javascript\(/);
});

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

const RELOADABLE_MODULE = `
  AppMageExperience.defineModule({
    id: "systems/counter",
    create(ctx) {
      class CounterSystem extends AppMageExperienceSDK.System {
        constructor() { super(); this.count = 0; }
        update() { this.count += 1; }
        serializeState() { return { count: this.count }; }
        restoreState(state) {
          if (typeof state?.count !== "number") throw new Error("incompatible");
          this.count = state.count;
        }
      }
      return new CounterSystem();
    },
    dispose(instance) { instance.dispose?.(); },
    serializeState(instance) { return instance.serializeState(); },
    restoreState(instance, state) { instance.restoreState(state); },
  });
`;

test("dispatcher: synchronous runtime operation resolves immediately with a structured result", async () => {
  const { dispatch } = await bootHarness({ entrypointSource: TRIVIAL_ENTRYPOINT });
  const raw = await dispatch({ requestId: "r1", sessionId: "session-1", operation: "runtime.listEntities", params: {} });
  const res = JSON.parse(raw);
  assert.equal(res.ok, true);
  assert.deepEqual(res.result, ["thing"]);
});

test("dispatcher: unknown/malformed operation returns a structured error, never throws", async () => {
  const { dispatch } = await bootHarness({ entrypointSource: TRIVIAL_ENTRYPOINT });
  const res = JSON.parse(await dispatch({ requestId: "r2", sessionId: "session-1", operation: "runtime.doesNotExist", params: {} }));
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "UNKNOWN_OPERATION");

  const malformed = JSON.parse(await dispatch("not even an object"));
  assert.equal(malformed.ok, false);
});

test("dispatcher: asynchronous runtime.reloadModule resolves a real Promise with a structured success result", async () => {
  const entrypointWithModule = `
    class MainEntryPoint extends AppMageExperienceSDK.EntryPoint {
      async mount(ctx) {
        const world = new AppMageExperienceSDK.World(ctx);
        const { definition } = await ctx.loadModule("systems/counter");
        const sys = definition.create(ctx);
        world.installSystem("CounterSystem", sys);
        sys.initialize?.();
        sys.start?.();
        ctx.registerReloadableSystem("systems/counter", "CounterSystem");
        return world;
      }
    }
    window.__appmageEntryPointClass = MainEntryPoint;
  `;
  const { dispatch, nativeMessages } = await bootHarness({
    entrypointSource: entrypointWithModule,
    extraFiles: { "test-project/src/systems/counter.js": RELOADABLE_MODULE },
  });

  const res = JSON.parse(await dispatch({ requestId: "r3", sessionId: "session-1", operation: "runtime.reloadModule", params: { moduleId: "systems/counter" } }));
  assert.equal(res.ok, true);
  assert.equal(res.result.generation, 2);
  assert.equal(res.result.previousGeneration, 1);
  assert.equal(res.result.stateRestored, true);
  assert.ok(nativeMessages.some((m) => m.op === "runtime.emit" && m.event === "module.reloaded"));
});

test("dispatcher: a rejected reload Promise surfaces as a structured error, not an unhandled rejection", async () => {
  const { dispatch, nativeMessages } = await bootHarness({ entrypointSource: TRIVIAL_ENTRYPOINT });
  const res = JSON.parse(await dispatch({ requestId: "r4", sessionId: "session-1", operation: "runtime.reloadModule", params: { moduleId: "systems/does-not-exist" } }));
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "MODULE_NOT_RELOADABLE");
  assert.ok(!nativeMessages.some((m) => m.op === "runtime.emit" && m.event === "module.reloaded"));
});

test("dispatcher: an exception thrown mid-operation still returns a bounded structured error", async () => {
  const { dispatch } = await bootHarness({ entrypointSource: TRIVIAL_ENTRYPOINT });
  const res = JSON.parse(await dispatch({ requestId: "r5", sessionId: "session-1", operation: "runtime.getEntity", params: { id: "missing" } }));
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "ENTITY_NOT_FOUND");
});
