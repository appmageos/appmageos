// The WhatsApp bridge's store loads its engine's SQLite with `require`, which Node doesn't give a module: on Node it never opened.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BridgeProviderStore } from "../../whatsapp-bridge/src/BridgeProviderStore.js";

test("the store opens on the engine that runs it", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bridge-store-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new BridgeProviderStore(dir);
  assert.equal(store.db.prepare("SELECT 1 AS one").get().one, 1);
  store.close();
});
