// Settings › My Account and Users: what a change does to which account, and that nothing is called done that wasn't.
import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import SystemRpc from "../src/server/rpc/SystemRpc.js";

async function account(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "account-changes-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const asked = [], sent = [], photo = { shown: true };
  const services = {
    OSIdentityService: { getCurrentUser: () => ({ username: "ann", uid: 1000, home }) },
    OSElevationService: { verifyElevationToken: (value, { scopes }) => value === "yes" && scopes.includes("settings.system") },
    OSConfigurationService: { signInPhotos: { url: async () => (photo.shown ? "/photo" : null), remove: async () => { photo.shown = false; } } },
    HomedUserService: new Proxy({}, { get: (_, method) => (method === "then" ? undefined : async (...args) => { asked.push([method, ...args]); return { success: true }; }) }),
  };
  const rpc = Object.create(SystemRpc.prototype);
  Object.defineProperties(rpc, { appServer: { value: { getService: async (name) => services[name], io: { emit: (topic, data) => sent.push([topic, data.hasAvatar]) } } }, appId: { value: "org.appmage.Settings" }, log: { value: { info() {}, warn() {} } } });
  return { rpc, home, asked, sent, photo };
}
const there = (file) => access(file).then(() => true, () => false);

test("my name and login shell change my own account, without an administrator; another shell is refused", async (t) => {
  const { rpc, asked } = await account(t);
  await rpc.updateMyProfile({ realName: " Ann Example ", shell: "/bin/zsh" });
  assert.deepEqual(asked, [["updateProfile", "ann", { realName: "Ann Example", shell: "/bin/zsh" }]]);
  await assert.rejects(rpc.updateMyProfile({ shell: "/tmp/mine" }), /Invalid shell/);
  assert.equal(asked.length, 1);
});

test("another account is listed, made and changed only with an administrator's approval", async (t) => {
  const { rpc, asked } = await account(t);
  const calls = [["listUsersWithDetails", undefined], ["createUser", { username: "ben", password: "made-up", realName: "Ben" }], ["updateUserProfile", { username: "ben", realName: "Ben Two" }]];
  for (const [method, input] of calls) for (const context of [undefined, { elevationToken: "other" }]) await assert.rejects(rpc[method](input, context), /elevation is required/, method);
  assert.deepEqual(asked, []);
  for (const [method, input] of calls) await rpc[method](input, { elevationToken: "yes" });
  assert.deepEqual(asked, [["list"],
    ["create", "ben", { password: "made-up", realName: "Ben", shell: "/bin/bash", isAdmin: false, storage: "subvolume" }],
    ["updateProfile", "ben", { realName: "Ben Two", shell: undefined }]]);
});

test("a new picture is mine at once, and the sign-in screen stops showing the old one", async (t) => {
  const { rpc, home, sent, photo } = await account(t), file = path.join(home, "new.png");
  await writeFile(file, "picture");
  assert.equal((await rpc.setMyAvatar({ imagePath: file })).hasAvatar, true);
  assert.deepEqual([await readFile(path.join(home, ".face"), "utf8"), await readFile(path.join(home, ".face.icon"), "utf8"), photo.shown, sent], ["picture", "picture", false, [["user-avatar-changed", true]]]);
  await assert.rejects(rpc.setMyAvatar({ imagePath: path.join(home, "none.png") }), /does not exist/);
});

test("a removed picture is gone; one that can't be removed is not called removed", async (t) => {
  const { rpc, home, sent } = await account(t);
  await writeFile(path.join(home, ".face"), "picture");
  assert.equal((await rpc.setMyAvatar({ remove: true })).hasAvatar, false); // .face.icon was never there
  assert.equal(await there(path.join(home, ".face")), false);
  await mkdir(path.join(home, ".face")); // stands for a file that can't be deleted
  await assert.rejects(rpc.setMyAvatar({ remove: true }));
  assert.deepEqual(sent, [["user-avatar-changed", false]]);
});
