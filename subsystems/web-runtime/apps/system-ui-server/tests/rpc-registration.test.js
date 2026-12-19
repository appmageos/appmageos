// Every RPC class in src/server/rpc is registered with the session runtime. The session
// discovers services by folder but registers RPCs by name in services.js; an RPC left out
// there is listed in the catalogue yet "unavailable" when called (FileIndexRpc).
import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const rpcDir = path.join(here, "../src/server/rpc");
const servicesFile = path.join(here, "../../user-session-server/src/session/services.js");

test("every system-ui-server RPC class is registered in the session runtime", async () => {
  const names = (await readdir(rpcDir)).filter((f) => f.endsWith(".js")).map((f) => f.slice(0, -3));
  const services = await readFile(servicesFile, "utf8");
  const missing = names.filter((name) => !new RegExp(`registerRpc\\(${name}\\)`).test(services));
  assert.deepEqual(missing, []);
});
