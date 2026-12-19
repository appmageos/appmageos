import {OsCalendarApp} from "../../src/client/components/OsCalendarApp.js";

function withDocument(callback) {
  const prior={document:globalThis.document,window:globalThis.window};
  globalThis.document={getElementById:()=>null,createElement:()=>({}),head:{appendChild(){}},removeEventListener(){}};
  globalThis.window=undefined;
  try{return callback();}finally{globalThis.document=prior.document;globalThis.window=prior.window;}
}

// Exercise the real component fields/shared executor. Only native styling and
// window chrome are absent in this host-only fixture.
export function calendarComponent(store,isLive=()=>true) {
  const app=withDocument(()=>new OsCalendarApp({store}));
  app.model.isLive=isLive;
  app.commands=app.initializeCapabilities();
  app.markCapabilitiesReady();
  return app;
}
export function destroyCalendarComponent(app) {return withDocument(()=>app.destroy());}
