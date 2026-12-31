// A container of our own image starts with our own first program and may start containers of its own. No other container gets
// either: "os: AppMageOS" can be written into any image, so only a fingerprint in root's record counts.
import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { IncusProvider } from "../src/server/services/machines/providers/IncusProvider.js";
import { isOwnContainerImage } from "../src/server/services/machines/own-images.js";

const OURS = "a".repeat(64), FOREIGN = "b".repeat(64), VM = "c".repeat(64);
const OWN = { "raw.lxc": "lxc.init.cmd = /usr/lib/appmage/appmage-container-init", "security.nesting": "true", "security.idmap.isolated": "true", "security.idmap.size": "1000000" };
const IMAGES = { [OURS]: { fingerprint: OURS, type: "container", properties: { os: "AppMageOS" } }, [FOREIGN]: { fingerprint: FOREIGN, type: "container", properties: { os: "AppMageOS" } },
  [VM]: { fingerprint: VM, type: "virtual-machine", properties: { os: "AppMageOS" } } };
const ALIASES = { appmageos: OURS, lookalike: FOREIGN, "appmageos-vm": VM };

/** A record in a folder of this test, whose account stands in for root. */
async function record(t, ...fingerprints) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "own-images-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const place = { file: path.join(folder, "own.json"), owner: process.getuid() };
  // As Root1 writes it (tests/root1/test_own_images.py).
  await writeFile(place.file, JSON.stringify({ images: fingerprints.map((fingerprint) => ({ fingerprint, release: "0.4.0", releaseSequence: 10, checkedAt: "2026-12-25T00:00:00Z" })), withdrawn: [] }), { mode: 0o644 });
  return place;
}
async function created(place, spec) {
  const provider = new IncusProvider();
  provider.ownImages = place;
  let payload;
  provider._request = async (method, address, body) => {
    if (method === "POST") { payload = body; return {}; }
    const [, alias] = /^\/1\.0\/images\/aliases\/(.+)$/u.exec(address) || [], [, image] = /^\/1\.0\/images\/([^/]+)$/u.exec(address) || [];
    const found = alias ? ALIASES[alias] && { target: ALIASES[alias] } : Object.values(IMAGES).find((one) => image && one.fingerprint.startsWith(image));
    if (!found) throw Object.assign(new Error("not found"), { statusCode: 404 });
    return found;
  };
  provider.getInstance = async () => ({});
  provider.graphicsConfigurator = { configureVmGraphics: async (config, devices) => ({ config, devices }) };
  await provider.createInstance({ name: "one", runtimeType: "incus-container", ...spec });
  return payload;
}
const local = (alias) => ({ type: "local", alias });

test("a container of our image gets our first program and nesting, and is made from the very image that was checked", async (t) => {
  const place = await record(t, OURS, VM);
  for (const source of [local("appmageos"), { type: "image", fingerprint: OURS }, { type: "image", fingerprint: OURS.slice(0, 12) }, { type: "appmage-artifact", alias: "appmageos" }]) {
    const { config, source: used } = await created(place, { source });
    assert.deepEqual(config, OWN);
    assert.deepEqual(used, { type: "image", fingerprint: OURS });
  }
});

test("a foreign container that calls itself AppMageOS gets neither, and no virtual machine does", async (t) => {
  const place = await record(t, OURS, VM);
  const foreign = await created(place, { source: local("lookalike") });
  assert.deepEqual([foreign.config, foreign.source], [{}, { type: "image", alias: "lookalike" }]);
  assert.deepEqual((await created(place, { source: local("not-here") })).config, {});
  for (const alias of ["appmageos-vm", "appmageos"]) {
    const { config } = await created(place, { runtimeType: "incus-vm", source: local(alias) });
    assert.equal(config["raw.lxc"], undefined);
    assert.equal(config["security.nesting"], undefined);
  }
});

test("lines for LXC never come from a request or a record, and nothing takes ours away", async (t) => {
  const place = await record(t, OURS);
  const asked = { "raw.lxc": "lxc.apparmor.profile = unconfined", "raw.idmap": "both 0 0", "raw.apparmor": "mount,", "raw.seccomp": "2", "security.privileged": "true" };
  assert.deepEqual((await created(place, { source: local("lookalike"), config: asked })).config, {});
  assert.deepEqual((await created(place, { source: local("appmageos"), config: asked, security: { nesting: false } })).config, OWN);
});

test("a record that somebody else could have written counts for nothing", async (t) => {
  const image = IMAGES[OURS], place = await record(t, OURS);
  assert.equal(await isOwnContainerImage(image, place), true);
  assert.equal(await isOwnContainerImage(image, { ...place, owner: place.owner + 1 }), false);
  await chmod(place.file, 0o666);
  assert.equal(await isOwnContainerImage(image, place), false);
  await chmod(place.file, 0o644);
  await chmod(path.dirname(place.file), 0o777);
  assert.equal(await isOwnContainerImage(image, place), false);
  await chmod(path.dirname(place.file), 0o755);
  assert.equal(await isOwnContainerImage({ ...image, properties: { os: "Debian" } }, place), false);
  await writeFile(place.file, "not json");
  assert.equal(await isOwnContainerImage(image, place), false);
  assert.equal(await isOwnContainerImage(image, { ...place, file: `${place.file}.none` }), false);
});
