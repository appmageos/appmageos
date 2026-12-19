import { OsFileManagerApp } from "../../src/client/components/OsFileManagerApp.js";
import { FilesSearchModel } from "../../src/client/FilesSearchModel.js";

// Construct the actual helper fields. Individual tests provide the rendered
// workspace/backend seams; no test-only production registry is maintained.
export function filesComponent({ ownerWindow = { innerWidth: 1200, addEventListener() {}, removeEventListener() {} } } = {}) {
  const saved = { document: globalThis.document, window: globalThis.window, location: globalThis.location };
  globalThis.document = { getElementById: () => null, createElement: () => ({}), head: { appendChild() {} }, removeEventListener() {} };
  globalThis.window = ownerWindow;
  globalThis.location = { search: "" };
  let app;
  try { app = new OsFileManagerApp({}); }
  finally { Object.assign(globalThis, saved); }
  const destroy = app.destroy.bind(app);
  app.destroy = () => {
    const prior = { document: globalThis.document, window: globalThis.window };
    globalThis.document = { removeEventListener() {} };
    globalThis.window = ownerWindow;
    try { return destroy(); }
    finally { Object.assign(globalThis, prior); }
  };
  return app;
}

export function filesContract(model, searchModel = new FilesSearchModel(model)) {
  const component = filesComponent();
  component.model.dispose();
  component.model = model;
  component.searchModel = model.search = searchModel;
  component.initializeCapabilities();
  component.markCapabilitiesReady();
  return component.applicationContract;
}
