// Files with a USB stick: open it, write to it, eject it. It needs exactly one stick, with nothing of value on it: on a
// virtual machine `just instance usb-drive plug --name <n> --size 2G`, formatted once. Only a file of its own is written.
// Run: just test-app-script <n> <uid> files/tests/live/disk.live.mjs
import assert from "node:assert/strict";
import { lstat, rm } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Files", name: "Files" });
const JOBS = ["open-disk", "eject-disk"];
const disks = () => app.rpc("RemovableMediaRpc.list");
try {
  const plugged = await disks();
  if (plugged.length !== 1) app.notRun("Open and eject a USB stick", { job: JOBS, way: "assistant" }, `Exactly one stick is needed; plugged in: ${plugged.length}`);
  else {
    const [disk] = plugged;
    await app.test("The Assistant opens the stick, writes a file and ejects it", { job: JOBS, way: "assistant" }, async () => {
      await app.openFromLauncher();
      const { path: where } = await app.assistant("files.disk.open", { disk: disk.id });
      const own = path.join(where, `appmage-live-${randomUUID()}.txt`);
      app.cleanup(() => rm(own, { force: true }));
      await app.rpc("FileManagerRpc.writeFile", { filePath: own, content: "on the stick\n" });
      assert.equal((await lstat(own)).size, 13);
      await app.rpc("FileManagerRpc.deletePaths", { paths: [own], recursive: false });
      const answer = await app.assistant("files.disk.eject", { disk: disk.id });
      assert.ok(answer.safeToRemove || answer.state === "writing");
      await app.until(async () => (await disks()).find((item) => item.id === disk.id)?.state === "ejected", "The stick was not ejected", 60_000);
    });
    await app.test("A click opens the ejected stick again, its button ejects it", { job: JOBS, way: "person" }, async () => {
      const now = async () => (await disks()).find((item) => item.id === disk.id), beside = ".ofm-sidebar-item-wrapper:has(> .ofm-sidebar-item .bi-usb-drive, > .ofm-sidebar-item .bi-check-circle) > .ofm-sidebar-item";
      await app.person([{ action: "wait", selector: beside, state: "enabled", timeout: 20_000 }, { action: "click", selector: beside }]);
      await app.until(async () => (await now())?.state === "open", "The stick did not open", 30_000);
      await app.person([{ action: "wait", selector: ".ofm-sidebar-eject-btn", state: "enabled", timeout: 20_000 }, { action: "click", selector: ".ofm-sidebar-eject-btn" }]);
      await app.until(async () => (await now())?.state === "ejected", "The stick was not ejected", 60_000);
    });
    await app.test("A stick that isn't there is neither opened nor ejected", { job: JOBS, way: "failure" }, async () => {
      await assert.rejects(app.assistant("files.disk.open", { disk: "never-plugged-in" }));
      await assert.rejects(app.assistant("files.disk.eject", { disk: "never-plugged-in" }));
    });
  }
} finally {
  await app.finish();
}
