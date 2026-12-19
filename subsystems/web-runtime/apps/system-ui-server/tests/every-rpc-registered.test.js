// An RPC file that no session registers is in the catalogue (the Assistant is told it exists)
// but every call fails "RPC method is unavailable" (UserExtensionRpc, found live).
import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const RPC_DIR = path.resolve(import.meta.dirname, "../src/server/rpc");
const SERVICES = path.resolve(import.meta.dirname, "../../user-session-server/src/session/services.js");

test("every RPC class in src/server/rpc is registered by the session server", async () => {
  const services = await readFile(SERVICES, "utf8");
  const missing = [];
  for (const file of (await readdir(RPC_DIR)).filter((f) => f.endsWith(".js"))) {
    const source = await readFile(path.join(RPC_DIR, file), "utf8");
    if (!/extends\s+BaseRpc\b/u.test(source)) continue;
    const name = file.replace(/\.js$/u, "");
    const imported = services.includes(`rpc/${name}.js.transpiled.mjs`) || services.includes(`rpc/${name}.js"`);
    const registered = new RegExp(`registerRpc\\(\\s*${name}\\b`, "u").test(services);
    if (!imported || !registered) missing.push(name);
  }
  assert.deepEqual(missing, [], "import the class's .transpiled.mjs in user-session-server/src/session/services.js and registry.registerRpc it");
});
