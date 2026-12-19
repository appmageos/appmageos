import {OsScannerApp} from "../../src/client/components/OsScannerApp.js";

export function scannerComponent(model) {
  const prior={document:globalThis.document,window:globalThis.window};
  globalThis.document={getElementById:()=>null,createElement:()=>({}),head:{appendChild(){}},removeEventListener(){}};
  globalThis.window=undefined;
  let app;
  try {app=new OsScannerApp({model});}
  finally {globalThis.document=prior.document;globalThis.window=prior.window;}
  app.initializeCapabilities();app.markCapabilitiesReady();
  return app;
}
