import { OsPhotosApp } from "../../src/client/components/OsPhotosApp.js";

export function photosComponent(config = {}) {
  const previous = { document: globalThis.document, window: globalThis.window };
  globalThis.document = { getElementById: () => null, createElement: () => ({}), head: { appendChild() {} }, removeEventListener() {} };
  globalThis.window = undefined;
  let app;
  try { app = new OsPhotosApp(config); }
  finally { globalThis.document = previous.document; globalThis.window = previous.window; }
  const destroy = app.destroy.bind(app);
  app.destroy = () => {
    const saved = globalThis.document;
    const savedWindow = globalThis.window;
    globalThis.document = { removeEventListener() {} };
    globalThis.window = {};
    try { return destroy(); } finally { globalThis.document = saved; globalThis.window = savedWindow; }
  };
  return app;
}

export function photoContract(model, component = photosComponent()) {
  if (component.model !== model) component.model.destroy();
  component.model = model;
  component.initializeCapabilities();
  component.markCapabilitiesReady();
  return component.applicationContract;
}
