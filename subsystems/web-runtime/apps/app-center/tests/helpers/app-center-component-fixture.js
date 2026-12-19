import {OsAppCenterApp} from "../../src/client/components/OsAppCenterApp.js";
export function appCenterComponent() {
 const prior={document:globalThis.document,window:globalThis.window};
 globalThis.document={getElementById:()=>null,createElement:()=>({}),head:{appendChild(){}},removeEventListener(){}};globalThis.window=undefined;
 let app;try {app=new OsAppCenterApp({});}finally {globalThis.document=prior.document;globalThis.window=prior.window;}
 const destroy=app.destroy.bind(app);
 app.destroy=()=>{const saved=globalThis.document;globalThis.document={removeEventListener(){}};try{return destroy();}finally{globalThis.document=saved;}};
 return app;
}
