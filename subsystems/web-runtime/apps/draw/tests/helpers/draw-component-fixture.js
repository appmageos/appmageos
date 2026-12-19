import { OsDrawApp } from "../../src/client/components/OsDrawApp.js";
import { UiController } from "../../../system-ui-server/src/client/core/UiController.js";

export function drawUiController(context) {
  const controller = new UiController(context);
  const runtimeContext = controller.runtimeContext.bind(controller);
  controller.runtimeContext = () => {
    const previous = globalThis.window;
    globalThis.window = { location: { pathname: "/draw", search: "" } };
    try { return runtimeContext(); } finally { globalThis.window = previous; }
  };
  return controller;
}

export function drawComponent(config = {}) {
  const previous = { document: globalThis.document, window: globalThis.window };
  globalThis.document = { getElementById: () => null, createElement: () => ({}), head: { appendChild() {} }, removeEventListener() {} };
  globalThis.window = undefined;
  let app;
  try { app = new OsDrawApp(config); }
  finally { globalThis.document = previous.document; globalThis.window = previous.window; }
  const setupCanvasEvents = app._setupCanvasEvents.bind(app);
  app._setupCanvasEvents = () => {
    const saved = globalThis.document;
    globalThis.document = { addEventListener() {}, removeEventListener() {} };
    try { return setupCanvasEvents(); } finally { globalThis.document = saved; }
  };
  const destroy = app.destroy.bind(app);
  app.destroy = () => {
    const saved = { document: globalThis.document, window: globalThis.window };
    globalThis.document = { removeEventListener() {} };
    globalThis.window = {};
    try { return destroy(); }
    finally { globalThis.document = saved.document; globalThis.window = saved.window; }
  };
  return app;
}

export function drawContract(model, delegate, component = drawComponent()) {
  component.model = model;
  if (delegate !== undefined) {
    for (const name of ["exportPng", "exportJson", "saveAgentActiveDocument", "verifyAgentSave"]) component[name] = delegate[name];
  }
  component.initializeCapabilities();
  component.markCapabilitiesReady();
  return component.applicationContract;
}

// A test view of actual executor outcomes, not copied callbacks or permissive
// registry mocks. Existing operation assertions retain their result shape;
// execute now includes real schema/availability/verification enforcement.
export function capabilityFixture(model, delegate) {
  const contract = drawContract(model, delegate);
  const description = contract.describe();
  return {
    commands: description.commands.map(metadata => {
      let verification;
      return { ...metadata,
        execute: async input => {
          const outcome = await contract.execute(metadata.id, input || {});
          verification = outcome.verification;
          return outcome.result;
        },
        verify: () => verification?.evidence || { passed: verification?.passed, verified: verification?.passed }
      };
    }),
    states: description.states.map(metadata => ({ ...metadata, read: input => contract.read(metadata.id, input || {}).value }))
  };
}
