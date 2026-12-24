import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { SharedStores } from "../../src/runtime-kit/SharedStores.js";
import { SharedAssetServer } from "../../src/gateway/AssetServer.js";

// What every account uses is there only when root has proven it: root's own regular file with mode 0644.
const me = process.getuid(), hash = (letter) => letter.repeat(64);
let root, stores;
async function file(name, mode = 0o644) {
  const target = path.join(root, name);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, name);
  await chmod(target, mode);
  return target;
}
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "appmage-stores-"));
  stores = new SharedStores({ root, owner: me });
});
afterEach(() => rm(root, { recursive: true, force: true }));

test("an asset counts only when it is proven", async () => {
  const good = await file(`assets/objects/sha256/${hash("a")}`);
  await file(`assets/objects/sha256/${hash("b")}`, 0o444); // root's already, still to be read once
  await file(`assets/objects/sha256/${hash("c")}`, 0o664);
  await symlink(good, stores.assetPath(hash("d")));
  execFileSync("mkfifo", ["-m", "644", stores.assetPath(hash("e"))]);
  expect(await stores.hasAsset(hash("a"))).toBe(true);
  for (const letter of ["b", "c", "d", "e", "f"]) expect(await stores.hasAsset(hash(letter))).toBe(false);
  for (const name of ["", "..", `../sha256/${hash("a")}`]) expect(await stores.hasAsset(name)).toBe(false);
  expect(await new SharedStores({ root, owner: me + 1 }).hasAsset(hash("a"))).toBe(false);
});

test("the gateway serves proven assets and nothing else", async () => {
  await file(`assets/objects/sha256/${hash("a")}`);
  await file(`assets/objects/sha256/${hash("b")}`, 0o444);
  const get = (name, owner = me) => new SharedAssetServer(new SharedStores({ root, owner })).serve(name, new Request("http://local/"));
  expect(await (await get(`/${hash("a")}`)).text()).toContain(hash("a"));
  for (const name of [`/${hash("b")}`, "/", `/x/../${hash("a")}`]) expect(await get(name)).toBeNull();
  expect(await get(`/${hash("a")}`, me + 1)).toBeNull();
});

test("a model counts only when all its files are proven, in folders that only root changes", async () => {
  await file("ai-models/tts/voice/v.tar.bz2");
  await file("ai-models/tts/voice/unpacked/model.onnx");
  const has = (files = ["v.tar.bz2"], unpacked = "unpacked", from = stores) => from.hasModel("tts", "voice", files, unpacked);
  expect(await has()).toBe(true);
  expect(await has(["v.tar.bz2", "gone"])).toBe(false);
  expect(await has([])).toBe(false);
  expect(await has(["v.tar.bz2"], "gone")).toBe(false);
  expect(await has(["../voice/v.tar.bz2"])).toBe(false);
  expect(await has(undefined, undefined, new SharedStores({ root, owner: me + 1 }))).toBe(false);
  await chmod(path.join(root, "ai-models/tts/voice"), 0o777);
  expect(await has()).toBe(false);
});
