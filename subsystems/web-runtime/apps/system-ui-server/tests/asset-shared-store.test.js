// An asset gets into the store every account uses only through root, which names it by the hash it reads itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import AssetEngineService from "../src/server/services/AssetEngineService.js";

const content = "{\"asset\":1}";
const hash = createHash("sha256").update(content).digest("hex");

function engine(answer = { ok: true, alreadyThere: false }) {
  const added = [], rows = new Map([["seed:cube", { id: "seed:cube", localStatus: "not_cached" }]]);
  const service = Object.assign(Object.create(AssetEngineService.prototype), {
    index: { getById: async (id) => rows.get(id), upsert: async (row) => { rows.set(row.id, row); } },
    _providerById: new Map([["seed", { id: "seed", resolve: async () => ({ inline: content }) }]]),
    _downloadStatus: new Map(),
    _root1: async () => ({ addSharedAsset: async (...args) => { added.push(args); if (answer instanceof Error) throw answer; return answer; } }),
  });
  return { service, added, rows };
}

test("root stores the asset under its hash", async () => {
  const { service, added, rows } = engine();
  const done = await service.download("seed:cube");
  assert.equal(done.localPath, `/var/lib/appmage/assets/objects/sha256/${hash}`);
  assert.equal(added.length, 1);
  assert.equal(added[0][0], hash);
  assert.equal(rows.get("seed:cube").localStatus, "cached");
});

test("an entry that is gone from the store is fetched again", async () => {
  const { service, added, rows } = engine();
  rows.set("seed:cube", { id: "seed:cube", localStatus: "cached", localObjectId: hash });
  await service.download("seed:cube");
  assert.equal(added.length, 1);
});

test("what root refuses is not said to be there", async () => {
  const { service, rows } = engine(new Error("checksum-mismatch"));
  await assert.rejects(() => service.download("seed:cube"), /checksum-mismatch/u);
  assert.equal(rows.get("seed:cube").localStatus, "failed");
});
