import { OsTerminalApp } from "../../src/client/components/OsTerminalApp.js";

// Construct the actual root with a synchronous scoped DOM, never a second
// registry or copied command callbacks. Other suites' globals remain untouched.
export function terminalComponent(model) {
  const saved = { document: globalThis.document, window: globalThis.window };
  let app;
  globalThis.document = { getElementById: () => null, createElement: () => ({}), head: { appendChild() {} }, removeEventListener() {} };
  globalThis.window = undefined;
  try { app = new OsTerminalApp({}); }
  finally { globalThis.document = saved.document; globalThis.window = saved.window; }
  if (model) { app.model.dispose(); app.model = model; app.panel = model.panel; }
  app.initializeCapabilities();
  app.markCapabilitiesReady();
  const destroy = app.destroy.bind(app);
  app.destroy = () => {
    const prior = { document: globalThis.document, window: globalThis.window };
    globalThis.document = { removeEventListener() {} };
    globalThis.window = {};
    try { return destroy(); }
    finally { globalThis.document = prior.document; globalThis.window = prior.window; }
  };
  return app;
}
