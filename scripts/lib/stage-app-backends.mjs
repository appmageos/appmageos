import {mkdir,readFile,writeFile} from "node:fs/promises";
import path from "node:path";
import {readApplicationPackages} from "./app-package-manifests.mjs";
import {compileApplicationRpc} from "./compile-app-rpc.mjs";

// Build-time only. Compile exact source-derived descriptors directly into the
// staging tree, never glob ignored host siblings left by deleted RPC source.
export async function stageApplicationBackends(sourceRoot,webRuntimeRoot) {
  const outputs=[];
  for (const app of await readApplicationPackages(sourceRoot)) {
    for (const rpc of app.backendModules.rpcs) {
      const source=path.join(sourceRoot,rpc.source);
      const output=path.join(webRuntimeRoot,"apps",app.package,rpc.module);
      await mkdir(path.dirname(output),{recursive:true});
      await writeFile(output,compileApplicationRpc(await readFile(source,"utf8"),source));
      outputs.push(output);
    }
  }
  return outputs;
}
