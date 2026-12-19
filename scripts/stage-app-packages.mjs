import { stageApplicationPackages } from "./lib/stage-app-packages.mjs";
const [sourceRoot, runtimeRoot] = process.argv.slice(2);
if (!sourceRoot || !runtimeRoot) throw new Error("Usage: stage-app-packages.mjs <repository> <staged-web-runtime>");
const result = await stageApplicationPackages(sourceRoot, runtimeRoot);
process.stdout.write(`Staged ${result.apps.length} application packages, ${result.sdks.length} SDK packages and ${result.compiled} fresh private RPC modules\n`);
