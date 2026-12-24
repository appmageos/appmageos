import { readFile } from "node:fs/promises";
import { compileApplicationRpc } from "../../../../../scripts/lib/compile-app-rpc.mjs";

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "/core/ComponentBase.js" || specifier.startsWith("/core/")) {
    return {
      shortCircuit: true,
      url: new URL("./mocks/ComponentBase.js", import.meta.url).href,
    };
  }
  return nextResolve(specifier, context);
}

// RPC sources use decorators. Bun, the suite's runner, reads them as they are; Node cannot, so a test
// that imports one died with a syntax error before it checked anything. Compiled here from the source
// itself, never from a build output that may be old.
export async function load(url, context, nextLoad) {
  if (/\/src\/server\/rpc\/[^/?#]+\.js$/u.test(url)) {
    const source = await readFile(new URL(url), "utf8");
    if (/^\s*@rpcMethod\b/mu.test(source)) {
      return { format: "module", shortCircuit: true, source: compileApplicationRpc(source, new URL(url).pathname) };
    }
  }
  return nextLoad(url, context);
}
