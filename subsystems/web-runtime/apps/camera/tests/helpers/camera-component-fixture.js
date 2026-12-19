import {OsCameraApp} from "../../src/client/components/OsCameraApp.js";
export function cameraComponent(model) {
 const prior={document:globalThis.document,window:globalThis.window};
 globalThis.document={getElementById:()=>null,createElement:()=>({}),head:{appendChild(){}},removeEventListener(){}};globalThis.window=undefined;
 let app;try {app=new OsCameraApp({model});}finally {globalThis.document=prior.document;globalThis.window=prior.window;}
 app.initializeCapabilities();app.markCapabilitiesReady();
 const destroy=app.destroy.bind(app);
 app.destroy=()=>{
   const previous=globalThis.document;
   globalThis.document={removeEventListener(){}};
   try {return destroy();}finally {globalThis.document=previous;}
 };
 return app;
}
