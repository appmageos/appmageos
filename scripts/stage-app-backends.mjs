import {stageApplicationBackends} from "./lib/stage-app-backends.mjs";
const [sourceRoot,webRuntimeRoot,...extra]=process.argv.slice(2);
if(!sourceRoot || !webRuntimeRoot || extra.length) throw new Error("Usage: stage-app-backends.mjs <declared-source-root> <staged-web-runtime-root>");
const outputs=await stageApplicationBackends(sourceRoot,webRuntimeRoot);
process.stdout.write(`Staged ${outputs.length} source-derived private RPC module(s)\n`);
