import {OsPrintQueueApp} from "../../src/client/components/OsPrintQueueApp.js";

function withDocument(callback) {
  const prior={document:globalThis.document,window:globalThis.window};
  globalThis.document={getElementById:()=>null,createElement:()=>({}),head:{appendChild(){}},removeEventListener(){}};
  globalThis.window=undefined;
  try{return callback();}finally{globalThis.document=prior.document;globalThis.window=prior.window;}
}

export function printQueueComponent(model,controller=null) {
  const app=withDocument(()=>new OsPrintQueueApp({model}));
  app.uiController=controller;
  app.initializeCapabilities();
  app.markCapabilitiesReady();
  return app;
}
export function commandsForModel(model) {return printQueueComponent(model).applicationContract;}
export function destroyPrintQueueComponent(app) {return withDocument(()=>app.destroy());}
