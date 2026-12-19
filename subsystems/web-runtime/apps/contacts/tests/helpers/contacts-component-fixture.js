import { OsContactsApp } from "../../src/client/components/OsContactsApp.js";

function withDocument(callback) {
  const prior = { document: globalThis.document, window: globalThis.window };
  globalThis.document = { getElementById: () => null, createElement: () => ({}), head: { appendChild() {} }, removeEventListener() {} };
  globalThis.window = undefined;
  try { return callback(); }
  finally { globalThis.document = prior.document; globalThis.window = prior.window; }
}

/** Real component fields/executor; only browser styling/chrome is stubbed. */
export function contactsComponent(store, isLive = () => true) {
  const app = withDocument(() => new OsContactsApp({ store }));
  app.model.isLive = isLive;
  app.commands = app.initializeCapabilities();
  app.markCapabilitiesReady();
  return app;
}

export function destroyContactsComponent(app) {
  return withDocument(() => app.destroy());
}
