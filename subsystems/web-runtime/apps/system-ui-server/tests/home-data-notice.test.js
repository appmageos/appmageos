// The visible warning when app data could not move into the home (appmage_user_dirs.py;
// user-home-persistence.md section 1b). Translated at its source (serverText).
import { test } from "node:test";
import assert from "node:assert/strict";
import { homeDataNotice, notifyHomeData } from "../src/server/desktop/HomeDataNotice.js";

const t = (key) => `<${key}>`;

test("no warning, no notice", async () => {
  assert.equal(homeDataNotice("", t), null);
  const added = [];
  const notice = await notifyHomeData({ appServer: null, notifications: { addNotification: async (n) => added.push(n) },
    translate: async () => t, env: {} });
  assert.equal(notice, null);
  assert.deepEqual(added, []);
});

test("each failure code is shown once, translated, with its reason", async () => {
  const added = [];
  await notifyHomeData({ appServer: null, notifications: { addNotification: async (n) => added.push(n) },
    translate: async () => t, env: { APPMAGE_HOME_DATA_WARNING: "low-space" } });
  assert.equal(added.length, 1);
  assert.equal(added[0].id, "home-data-warning");
  assert.equal(added[0].title, "<App data is still outside your home folder>");
  assert.match(added[0].text, /<Your home folder does not have enough free space\.>/u);
  assert.match(homeDataNotice("copy-failed", t).text, /<The move could not finish\.>/u);
  for (const code of ["too-large", "interrupted", "keyring-not-converted"]) assert.doesNotMatch(homeDataNotice(code, t).text, /could not finish/u);
});
