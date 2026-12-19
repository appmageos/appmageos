import test from "node:test";
import assert from "node:assert/strict";
import { OsBrowserApp } from "../src/client/components/OsBrowserApp.js";

// 2026-12-08: a site's permission decision was kept under the page's full URL (what the shell
// sent), so it held for that one path and the site asked again everywhere else.
test("a decision made on one page of a site holds for the whole site", () => {
  const storage = new Map([["appmage.browser.permissions", JSON.stringify({
    "https://os.appmage.online/admin/dashboard": { notifications: true, geolocation: true },
    "https://os.appmage.online/user": { microphone: true },
    "https://example.org": { camera: false },
  })]]);
  const before = globalThis.localStorage;
  globalThis.localStorage = { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)) };
  try {
    const app = Object.create(OsBrowserApp.prototype);
    app.permissionDefaults = app.profileStorage = globalThis.localStorage;
    assert.equal(app._getOriginPermission("https://os.appmage.online", "geolocation"), true);
    assert.equal(app._getOriginPermission("https://os.appmage.online", "microphone"), true);
    assert.equal(app._getOriginPermission("https://example.org", "camera"), false);
    assert.deepEqual(Object.keys(JSON.parse(storage.get("appmage.browser.permissions"))).sort(), ["https://example.org", "https://os.appmage.online"], "folded and saved");
  } finally {
    globalThis.localStorage = before;
  }
});

test("the shell sends the site's origin for permission requests and queries", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../../../shell/src/browser.rs", import.meta.url), "utf8");
  const request = source.slice(source.indexOf("content_wv.connect_permission_request("), source.indexOf("\"tab:permission-request\""));
  const query = source.slice(source.indexOf("content_wv.connect_query_permission_state("), source.indexOf("\"tab:permission-query\""));
  for (const handler of [request, query]) {
    assert.match(handler, /let origin = page_permission_origin\(/);
  }
});

// 2026-12-18: Gmail asked for notifications again although it was allowed, because the engine never
// learned the saved answer.
test("saved notification answers are sent to the engine, and again after a change (B-PERM-6)", () => {
  const storage = new Map([["appmage.browser.permissions", JSON.stringify({
    "https://mail.example": { notifications: true, camera: true }, "https://news.example": { notifications: false }, "https://maps.example": { geolocation: true },
  })]]);
  const sent = [];
  const app = Object.create(OsBrowserApp.prototype);
  app.permissionDefaults = app.profileStorage = { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)) };
  app.bus = { setNotificationAnswers: (...answers) => sent.push(answers) };
  app._updatePermissionBadge = () => {};
  app._sendNotificationAnswers();
  app._setOriginPermission("https://chat.example", "notifications", true);
  app._clearOriginPermission("https://news.example", "notifications");
  assert.deepEqual(sent, [
    [["https://mail.example"], ["https://news.example"]],
    [["https://mail.example", "https://chat.example"], ["https://news.example"]],
    [["https://mail.example", "https://chat.example"], []],
  ]);
  app.isIncognito = true;
  app._sendNotificationAnswers();
  app._setOriginPermission("https://private.example", "notifications", true);
  assert.equal(sent.length, 3, "a private window sends nothing");
});
