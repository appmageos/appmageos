// The photo beside a name on the sign-in screen: the copy handed to Root1, its address, and the file route.
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { MAX_PHOTO_BYTES, SignInPhotos, signInPhotoHandler } from "../src/server/helpers/sign-in-photo.js";
import { signInPhoto } from "../../settings/src/client/sign-in-photo.js";
import { showPhoto } from "../../desktop-shell/src/client/PersonPhoto.js";

async function photos(run = async () => {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sign-in-photo-test-"));
  const asked = [];
  await mkdir(path.join(dir, "kept"));
  const store = new SignInPhotos({ dir: path.join(dir, "kept"), workDir: dir, root1: async () => ({ run: async (args) => { asked.push(args); await run(args); } }) });
  return { store, asked, dir, end: () => rm(dir, { recursive: true }) };
}

test("the copy names no account, and nothing of it is left behind, also after a refusal", async () => {
  let handed;
  const { store, asked, dir, end } = await photos(async ([verb, file]) => { if (verb !== "sign-in-photo-set") return; handed = await readFile(file, "utf8"); if (handed === "no") throw new Error("refused"); });
  await store.set(Buffer.from("picture").toString("base64"));
  assert.equal(handed, "picture");
  assert.equal(asked[0].length, 2);
  await assert.rejects(store.set(Buffer.from("no").toString("base64")), /refused/);
  assert.deepEqual(await readdir(dir), ["kept"]);
  asked.length = 0;
  for (const bad of ["", Buffer.alloc(MAX_PHOTO_BYTES + 1).toString("base64")]) await assert.rejects(store.set(bad), { code: "INVALID_PARAMS" });
  await store.remove();
  await store.remove(1001);
  assert.deepEqual(asked, [["sign-in-photo-remove"], ["sign-in-photo-remove", "1001"]]);
  await end();
});

test("the address exists only with a photo, and the route takes only a UID", async () => {
  const { store, dir, end } = await photos();
  assert.equal(await store.url(1000), null);
  await writeFile(path.join(dir, "kept", "1000.png"), "x");
  assert.match(await store.url(1000), /^\/assets\/sign-in-photos\/1000\?v=\d+$/);
  await writeFile(path.join(dir, "secret.png"), "x");
  const get = async (uid) => {
    const answer = { code: 200 };
    const res = { status: (code) => { answer.code = code; return res; }, send: () => answer, set: () => {}, sendFile: (file) => { answer.file = file; return answer; } };
    await signInPhotoHandler(store)({ params: { uid } }, res);
    return answer;
  };
  assert.equal((await get("1000")).file, path.join(dir, "kept", "1000.png"));
  for (const uid of ["../secret", "1001", "", undefined]) assert.equal((await get(uid)).code, 404, uid);
  await end();
});

test("Settings draws the middle of the picture anew, and a broken one is an error", async () => {
  const drawn = [];
  const doc = { createElement: () => ({ getContext: () => ({ drawImage: (_image, ...where) => drawn.push(where) }), toDataURL: () => "data:image/png;base64,AAAA" }) };
  const image = (event) => ({ naturalWidth: 400, naturalHeight: 200, set src(_) { queueMicrotask(() => this[event]()); } });
  assert.equal(await signInPhoto("/a", { doc, createImage: () => image("onload") }), "AAAA");
  assert.deepEqual(drawn, [[100, 0, 200, 200, 0, 0, 256, 256]]);
  await assert.rejects(signInPhoto("/a", { doc, createImage: () => image("onerror") }));
});

test("a page shows only this route's photos, and a broken one gives way to the initial", () => {
  const shown = [];
  const host = { style: {}, querySelector: () => null, append: (image) => shown.push(image) };
  const createImage = () => ({ style: {}, remove() { shown.splice(shown.indexOf(this), 1); } });
  for (const address of [null, "", "https://example.com/a.png", "/api/fs/read?path=/etc/passwd"]) showPhoto(host, address, { createImage });
  assert.deepEqual(shown, []);
  showPhoto(host, "/assets/sign-in-photos/1000?v=5", { createImage });
  assert.equal(shown.length, 1);
  shown[0].onerror();
  assert.deepEqual(shown, []);
});

test("a picture that isn't there leaves the photo on the sign-in screen; a new one takes it away", async () => {
  const { default: SystemRpc } = await import("../src/server/rpc/SystemRpc.js.transpiled.mjs");
  const home = await mkdtemp(path.join(os.tmpdir(), "avatar-test-"));
  let taken = 0;
  const services = { OSIdentityService: { getCurrentUser: () => ({ uid: 1000, username: "a", home }) },
    OSConfigurationService: { signInPhotos: { url: async () => "/assets/sign-in-photos/1000", remove: async () => { taken += 1; } } } };
  const rpc = Object.assign(Object.create(SystemRpc.prototype), { appServer: { getService: async (name) => services[name] } });
  await assert.rejects(rpc.setMyAvatar({ imagePath: path.join(home, "gone.png") }));
  await assert.rejects(rpc.setMyAvatar({}));
  assert.equal(taken, 0);
  await writeFile(path.join(home, "new.png"), "x");
  await rpc.setMyAvatar({ imagePath: path.join(home, "new.png") });
  assert.equal(taken, 1);
  await rm(home, { recursive: true });
});
