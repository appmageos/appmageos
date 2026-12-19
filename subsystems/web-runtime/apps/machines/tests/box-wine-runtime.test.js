import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { wineRecipe } from "../../../../../scripts/lib/wine-recipe.mjs";
import { WineBox, wineArtifact } from "../src/server/services/machines/boxes/WineBox.js";
import TaskRunnerService from "../../system-ui-server/src/server/services/TaskRunnerService.js";
import { testStore } from "./fixtures/boxTestStore.js";

function fixture(portal) {
  const task = { id: "runtime", status: "running", metadata: { totalBytes: 7 }, phase: "setup" };
  const phases = [];
  const runner = Object.assign(Object.create(TaskRunnerService.prototype), {
    getTask: id => id === task.id ? task : undefined,
    appServer: { getService: name => {
      assert.equal(name, "OSSupernet");
      return { getPortalUrl: () => portal };
    } },
    updateTask(item, fields) {
      assert.equal(item, task);
      Object.assign(item, fields);
      phases.push([item.phase, item.metadata.totalBytes]);
    }
  });
  return { task, runner, phases };
}

test("runtime archive enforces the OS pin, maintains one task and removes its staging directory", async t => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "runtime-transfer-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const bytes = Buffer.alloc(1048576, 42);
  const pin = { name: "wine", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  let requested;
  const server = createServer((req, res) => { requested = req.url; res.end(bytes); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { task, runner, phases } = fixture("http://127.0.0.1:" + server.address().port + "/");
  const transfer = (artifact, consume = () => assert.fail("unexpected import")) =>
    runner.withRuntimeArchive(task.id, artifact, scratch, consume);
  task.message = "Creating Box";
  await transfer(pin, async file => {
    assert.equal(task.message, "Importing runtime");
    assert.equal(task.metadata.indeterminate, true);
    assert.deepEqual(await readFile(file), bytes);
  });
  assert.equal(task.message, "Creating Box");
  assert.equal(task.metadata.indeterminate, undefined);
  assert.equal(requested, "/artifacts/subsystems/boxes/wine/" + pin.sha256 + ".tar");
  assert.ok(phases.some(([phase, total]) => phase === "download" && total === bytes.length));
  assert.equal(task.metadata.totalBytes, 7);
  assert.equal(task.phase, "setup");
  await assert.rejects(transfer({ ...pin, sha256: "1".repeat(64) }), /checksum/);
  await assert.rejects(transfer({ ...pin, size: 1 }), /size|limit/);
  await assert.rejects(transfer(pin, () => { throw Error("import failed"); }), /import failed/);
  assert.equal(task.message, "Creating Box");
  runner.reportRuntimeTransfer(task, { downloadedBytes: 0, totalBytes: pin.size });
  task.status = "cancelled";
  task.message = "Operation cancelled by user";
  runner.reportRuntimeTransfer(task, null);
  assert.equal(task.message, "Operation cancelled by user");
  assert.equal(task.metadata.totalBytes, 7);
  await assert.rejects(transfer(pin), /active installation/);
  assert.deepEqual(await readdir(scratch), []);
});

test("Wine binds the recipe, OS, architecture and exact image identity, including offline reuse", async () => {
  assert.equal(createHash("sha256").update(wineRecipe).digest("hex"), wineArtifact.recipe);
  const image = { Id: wineArtifact.imageId, Labels: { "io.appmage.recipe": wineArtifact.recipe }, Os: "linux", Architecture: "amd64" };
  let installed = false, downloads = 0;
  const provider = new WineBox({
    runtime: { scratch: "/scratch", run: async args => {
      if (args[0] === "load") {
        assert.deepEqual(args, ["load", "--quiet", "--input", "/archive"]);
        installed = true;
      } else if (args[1] === "exists") {
        assert.equal(args[2], wineArtifact.imageId);
        if (!installed) throw Object.assign(Error("missing"), { code: 1 });
      } else {
        assert.deepEqual(args, ["image", "inspect", wineArtifact.imageId]);
        return { stdout: JSON.stringify([image]) };
      }
    } },
    machines: { appServer: { getService: () => ({ withRuntimeArchive: async (id, pin, dir, consume) => {
      assert.equal(id, "task");
      assert.equal(pin, wineArtifact);
      assert.equal(dir, "/scratch");
      downloads++;
      await consume("/archive");
    } }) } }
  });
  assert.equal(await provider.prepare("task"), image.Id);
  assert.equal(await provider.prepare(), image.Id);
  assert.equal(downloads, 1);
  for (const [key, invalid] of [["Architecture", "arm64"], ["Os", "other"], ["Id", "0".repeat(64)], ["Labels", {}]]) {
    const old = image[key];
    image[key] = invalid;
    await assert.rejects(provider.prepare(), /identity mismatch/);
    image[key] = old;
  }
});

test("import the pinned MageLink Wine archive into a disposable rootless store", {
  skip: !process.env.APPMAGE_WINE_TEST_PORTAL || !process.env.APPMAGE_BOX_TEST_STORE, timeout: 600000
}, async () => {
  const { runner, task, phases } = fixture(process.env.APPMAGE_WINE_TEST_PORTAL);
  const runtime = testStore(process.env.APPMAGE_BOX_TEST_STORE);
  const provider = new WineBox({ runtime, machines: { appServer: { getService: () => runner } } });
  assert.equal(await provider.hasImage(), false);
  assert.equal(await provider.prepare(task.id), wineArtifact.imageId);
  assert.ok(phases.some(([phase, total]) => phase === "download" && total === wineArtifact.size));
  assert.equal(await provider.prepare(), wineArtifact.imageId);
});
