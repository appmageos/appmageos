import { OsOfficeApp } from "../src/client/components/OsOfficeApp.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";

// Only the native DOM boundary is substituted. Construction, field discovery,
// duplicate detection, execution, validation and verification are production code.
export function createOfficeFixture(t) {
  const oldWindow = globalThis.window, oldDocument = globalThis.document;
  const style = Object.getOwnPropertyDescriptor(OsOfficeApp.prototype, "applyStyles");
  globalThis.window = new EventTarget();
  globalThis.document = { removeEventListener() {}, createElement() { return {}; } };
  Object.defineProperty(OsOfficeApp.prototype, "applyStyles", { configurable: true, value() {} });
  const app = new OsOfficeApp({ appClient: null });
  t.after(() => {
    try { app.destroy(); } finally {
      if (style) Object.defineProperty(OsOfficeApp.prototype, "applyStyles", style);
      else delete OsOfficeApp.prototype.applyStyles;
      globalThis.window = oldWindow; globalThis.document = oldDocument;
    }
  });
  const controller = Object.create(UiController.prototype);
  Object.assign(controller, { commands: new Map(), controls: new Map(), instanceId: "office-controller", generation: 1,
    register() {}, runtimeContext() { return { controllerInstanceId: this.instanceId, generation: this.generation }; } });
  app.uiController = controller;
  app.initializeCapabilities(); app.markCapabilitiesReady(); app._officeLoaded = true;
  return app;
}
