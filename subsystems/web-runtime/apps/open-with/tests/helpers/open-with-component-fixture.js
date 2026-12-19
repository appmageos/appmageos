import { OsOpenWithApp } from "../../src/client/components/OsOpenWithApp.js";

// Construct the actual component. Only DOM/style setup is isolated; helpers
// register through production ComponentBase, never a permissive fake registry.
export function openWithComponent(config = {}) {
  const previous = { document: globalThis.document, window: globalThis.window };
  globalThis.document = { getElementById: () => null, createElement: () => ({}), head: { appendChild() {} }, removeEventListener() {} };
  globalThis.window = undefined;
  let app;
  try { app = new OsOpenWithApp(config); }
  finally { globalThis.document = previous.document; globalThis.window = previous.window; }
  const destroy = app.destroy.bind(app);
  app.destroy = () => {
    const saved = globalThis.document;
    globalThis.document = { removeEventListener() {} };
    try { return destroy(); } finally { globalThis.document = saved; }
  };
  return app;
}
