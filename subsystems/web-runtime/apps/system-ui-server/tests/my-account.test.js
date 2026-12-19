import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import UsersPanel from "../../settings/src/client/components/panels/UsersPanel.js";
import MyAccountPanel from "../../settings/src/client/components/panels/MyAccountPanel.js";

test("UsersPanel requires administrator elevation (adminOnly = true)", () => {
  assert.equal(UsersPanel.adminOnly, true, "UsersPanel must be gated behind administrator elevation");
  assert.equal(UsersPanel.id, "users");
  assert.equal(UsersPanel.label, "Users");
});

test("MyAccountPanel is accessible to all users without elevation (adminOnly = false)", () => {
  assert.equal(MyAccountPanel.adminOnly, false, "MyAccountPanel must be accessible without admin elevation");
  assert.equal(MyAccountPanel.id, "my-account");
  assert.equal(MyAccountPanel.label, "My Account");
  assert.equal(MyAccountPanel.position, 100);
});

test("SystemRpc defines My Account self-service methods", () => {
  const rpcFile = path.resolve(import.meta.dirname, "../src/server/rpc/SystemRpc.js");
  const content = fs.readFileSync(rpcFile, "utf8");

  assert.ok(content.includes("async getMyAccount"), "SystemRpc must define getMyAccount");
  assert.ok(content.includes("async changeMyPassword"), "SystemRpc must define changeMyPassword");
  assert.ok(content.includes("async updateMyProfile"), "SystemRpc must define updateMyProfile");
  assert.ok(content.includes("async setMyAvatar"), "SystemRpc must define setMyAvatar");

  // Ensure getMyAccount and updateMyProfile do not check elevationToken
  const getMyAccountBody = content.match(/async getMyAccount[\s\S]*?async changeMyPassword/)?.[0] || "";
  assert.ok(!getMyAccountBody.includes("verifyElevationToken"), "getMyAccount must not require administrator elevation");

  const updateMyProfileBody = content.match(/async updateMyProfile[\s\S]*?async setMyAvatar/)?.[0] || "";
  assert.ok(!updateMyProfileBody.includes("verifyElevationToken"), "updateMyProfile must not require administrator elevation");
});
