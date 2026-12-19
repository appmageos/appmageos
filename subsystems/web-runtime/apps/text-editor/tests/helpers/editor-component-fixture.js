import { OsTextEditorApp } from "../../src/client/components/OsTextEditorApp.js";

// Synchronous scoped construction of the actual root, not prototype-only
// private registry mocks. Rendering/file/native-dialog seams remain per test.
export function editorComponent() {
  const saved = { document: globalThis.document, window: globalThis.window };
  globalThis.document = { getElementById: () => null, createElement: () => ({}), head: { appendChild() {} }, removeEventListener() {} };
  globalThis.window = undefined;
  let app;
  try { app = new OsTextEditorApp({}); }
  finally { globalThis.document = saved.document; globalThis.window = saved.window; }
  const destroy = app.destroy.bind(app);
  app.destroy = () => {
    const prior = { document: globalThis.document, window: globalThis.window };
    globalThis.document = { removeEventListener() {} };
    globalThis.window = { removeEventListener() {} };
    try { return destroy(); }
    finally { globalThis.document = prior.document; globalThis.window = prior.window; }
  };
  return app;
}

export function editorContract(model) {
  const component = editorComponent();
  component.model.dispose();
  component.model = model;
  component.initializeCapabilities();
  component.markCapabilitiesReady();
  return { component, contract: component.applicationContract };
}
