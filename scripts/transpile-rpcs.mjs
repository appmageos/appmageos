const print = (...args) => process.stdout.write(args.map(a => typeof a === "string" ? a : JSON.stringify(a, null, 2)).join(" ") + "\n");
const printError = (...args) => process.stderr.write(args.map(a => typeof a === "string" ? a : (a instanceof Error ? (a.stack || a.message) : JSON.stringify(a, null, 2))).join(" ") + "\n");
import { createRequire } from "module";
import { readFileSync, writeFileSync, readdirSync, existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import {readApplicationPackages} from "./lib/app-package-manifests.mjs";
import {compileApplicationRpc} from "./lib/compile-app-rpc.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT_DIR = join(__dirname, "..");

const APPS_CORE_DIR = join(ROOT_DIR, "subsystems/web-runtime/apps/system-ui-server");

// Create a require function scoped to the apps/system-ui-server directory so it resolves its node_modules
const require = createRequire(join(APPS_CORE_DIR, "package.json"));
const { transformSync } = require("@babel/core");

// Resolve the plugins using the scoped require
const decoratorPlugin = require.resolve("@babel/plugin-proposal-decorators");
const runtimePlugin = require.resolve("@babel/plugin-transform-runtime");

const babelConfig = {
  plugins: [
    [
      decoratorPlugin,
      {
        version: "legacy"
      }
    ],
    runtimePlugin
  ]
};

print("==> [Transpile] Starting RPC compilation on host...");

const targets = [
  join(APPS_CORE_DIR, "src/server/rpc")
].filter(dir => existsSync(dir));

try {
  let totalSuccess = 0;
  for (const dir of targets) {
    print(`   Processing directory: ${dir}`);
    const files = readdirSync(dir).filter(f => f.endsWith(".js") && !f.endsWith(".transpiled.mjs"));
    
    for (const file of files) {
      const srcPath = join(dir, file);
      const destPath = join(dir, `${file}.transpiled.mjs`);
      
      print(`      Transpiling: ${file} -> ${file}.transpiled.mjs`);
      const code = readFileSync(srcPath, "utf8");
      
      const result = transformSync(code, {
        filename: srcPath,
        sourceType: "module",
        ...babelConfig
      });

      writeFileSync(destPath, result.code, "utf8");
      totalSuccess++;
    }
  }

  for(const app of await readApplicationPackages(ROOT_DIR)) for(const rpc of app.backendModules.rpcs) {
    const srcPath=join(ROOT_DIR,rpc.source);
    writeFileSync(`${srcPath}.transpiled.mjs`,compileApplicationRpc(readFileSync(srcPath,"utf8"),srcPath),"utf8");
    totalSuccess++;
  }
  print(`==> [Transpile] Successfully compiled ${totalSuccess} RPC file(s) across target directories and application packages.`);
} catch (err) {
  printError("\x1b[31m==> [Transpile] Error during transpilation:\x1b[0m", err.stack || err.message);
  process.exit(1);
}
