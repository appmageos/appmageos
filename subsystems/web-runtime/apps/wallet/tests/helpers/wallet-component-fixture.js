import {OsWalletApp} from "../../src/client/components/OsWalletApp.js";
export function walletComponent() {
 const previous={document:globalThis.document,window:globalThis.window};
 globalThis.document={getElementById:()=>null,createElement:()=>({}),head:{appendChild(){}},removeEventListener(){}};globalThis.window=undefined;
 let app;try {app=new OsWalletApp({});}finally {globalThis.document=previous.document;globalThis.window=previous.window;}
 app.appClient={socket:null};
 const destroy=app.destroy.bind(app);
 app.destroy=()=>{const saved=globalThis.document;globalThis.document={removeEventListener(){}};try{return destroy();}finally{globalThis.document=saved;}};
 return app;
}
