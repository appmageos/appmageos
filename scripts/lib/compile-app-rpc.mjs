import {createRequire} from "node:module";

const require=createRequire(new URL("../../subsystems/web-runtime/apps/system-ui-server/package.json",import.meta.url));
/** Private RPC artifacts keep native ESM and inline the small decorator helper.
 * No undeclared @babel/runtime import is introduced into an independent app.
 */
export function compileApplicationRpc(source,filename) {
  const {transformSync}=require("@babel/core");
  return transformSync(source,{filename,sourceType:"module",babelrc:false,configFile:false,
    plugins:[[require.resolve("@babel/plugin-proposal-decorators"),{version:"legacy"}]]}).code;
}
