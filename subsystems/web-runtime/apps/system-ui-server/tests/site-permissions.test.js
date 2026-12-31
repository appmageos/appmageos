// 2026-12-08: the pages in app windows (Omnix) were refused the camera, microphone,
// location and notifications without a word. They are now asked through the OS dialog, the
// "Always allow" answers are remembered per app and site, and Settings can take them back.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SITE_PERMISSION_KINDS, SitePermissionStore, createSitePermissionPrompter, decideSitePermission, kindParts, parseIso6709, siteOrigin, sitePermissionDialog, timezoneLocation } from "../src/server/permissions/SitePermissions.js";
import { SitePermissionBridge } from "../../desktop-shell/src/client/components/desktop/SitePermissionBridge.js";
import AppPermissionsPanel from "../../settings/src/client/components/panels/AppPermissionsPanel.js";

async function tempStore() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "site-perms-"));
  return { dir, store: new SitePermissionStore({ file: path.join(dir, "site-permissions.json") }) };
}

const OMNIX = { appId: "web.omnix", appName: "Omnix", origin: "https://omnix.appmage.online/app/inbox?x=1" };

test("a first request asks the person; only Always allow is remembered, per app and site", async () => {
  const { dir, store } = await tempStore();
  try {
    const asked = [];
    const answer = (decision) => async (request) => { asked.push(request); return decision; };
    assert.deepEqual(await decideSitePermission({ store, prompt: answer("once"), ...OMNIX, kind: "camera" }), { decision: "once", remembered: false });
    assert.equal(asked[0].origin, "https://omnix.appmage.online", "the site, not the page");
    assert.equal(await store.lookup("web.omnix", "https://omnix.appmage.online", "camera"), null, "Allow once is not remembered");
    assert.deepEqual(await decideSitePermission({ store, prompt: answer("deny"), ...OMNIX, kind: "location" }), { decision: "deny", remembered: false });
    assert.equal(await store.lookup("web.omnix", "https://omnix.appmage.online", "location"), null, "Don't allow holds in the window only");
    assert.deepEqual(await decideSitePermission({ store, prompt: answer("always"), ...OMNIX, kind: "camera-microphone" }), { decision: "always", remembered: false });
    asked.length = 0;
    assert.deepEqual(await decideSitePermission({ store, prompt: answer("deny"), ...OMNIX, kind: "microphone" }), { decision: "always", remembered: true });
    assert.equal(asked.length, 0, "remembered: not asked again");
    assert.equal(await store.lookup("web.other", "https://omnix.appmage.online", "camera"), null, "another app asks for itself");
    // Persisted, and Settings can take it back.
    const reloaded = new SitePermissionStore({ file: store.file });
    assert.equal((await reloaded.list()).length, 2);
    assert.equal(await reloaded.forget({ appId: "web.omnix", origin: "https://omnix.appmage.online", kind: "camera" }), 1);
    assert.equal(await reloaded.lookup("web.omnix", "https://omnix.appmage.online", "camera-microphone"), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("nothing is allowed without the person", async () => {
  const { dir, store } = await tempStore();
  try {
    assert.equal((await decideSitePermission({ store, prompt: null, ...OMNIX, kind: "camera" })).decision, "deny", "no dialog host");
    assert.equal((await decideSitePermission({ store, prompt: async () => "yes", ...OMNIX, kind: "camera" })).decision, "deny", "no real answer");
    assert.equal((await decideSitePermission({ store, prompt: async () => "always", ...OMNIX, kind: "midi" })).decision, "deny", "unknown kind");
    assert.equal((await decideSitePermission({ store, prompt: async () => "always", ...OMNIX, origin: "file:///etc", kind: "camera" })).decision, "deny", "not a website");
    assert.deepEqual(await decideSitePermission({ store, prompt: createSitePermissionPrompter(null), ...OMNIX, kind: "camera" }), { decision: "not-asked", remembered: false }, "no screen to ask on");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the dialog names the site, the app and what it wants, with the three answers", async () => {
  const t = (key, params = {}) => Object.entries(params).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, value), key);
  const dialog = sitePermissionDialog(t, { appName: "Omnix", origin: "https://omnix.appmage.online", kind: "camera-microphone" });
  assert.equal(dialog.title, "Allow omnix.appmage.online to use your camera and microphone?");
  assert.match(dialog.message, /omnix\.appmage\.online is open in Omnix/);
  assert.deepEqual(dialog.actions.map((a) => a.id), ["deny", "once", "always"]);
  assert.equal(dialog.humanOnly, true);
  // The prompter opens it on the trusted overlay and returns the person's answer.
  let opened = null;
  const windows = {
    openTransientSurface: async (request) => { opened = request; },
    awaitTransientResult: () => Promise.resolve({ reason: "action", action: "once" }),
    forgetTransientResult() {},
  };
  const prompt = createSitePermissionPrompter({ getService: async (name) => (name === "DesktopWindowService" ? windows : null) });
  assert.equal(await prompt({ appId: "web.omnix", appName: "Omnix", origin: "https://omnix.appmage.online", kind: "location" }), "once");
  assert.equal(opened.component, "dialog");
  assert.match(opened.props.title, /know your location/);
});

test("every kind has dialog text in all five dictionaries", async () => {
  const { readFile } = await import("node:fs/promises");
  for (const lang of ["en", "es", "ar", "hi", "ta"]) {
    const dict = JSON.parse(await readFile(new URL(`../src/client/i18n/${lang}.json`, import.meta.url), "utf8"));
    for (const what of Object.values(SITE_PERMISSION_KINDS)) assert.ok(dict[what], `${lang}: ${what}`);
    assert.ok(dict["{site} is open in {app}. You can change this later in Settings, Apps, App Permissions."], lang);
  }
  assert.deepEqual(kindParts("camera-microphone"), ["camera", "microphone"]);
  assert.equal(siteOrigin("https://a.example:8443/x"), "https://a.example:8443");
});

test("without GeoClue, pages get the time zone's city, marked approximate", async () => {
  assert.deepEqual(parseIso6709("+2232+08822"), { latitude: 22 + 32 / 60, longitude: 88 + 22 / 60 });
  assert.equal(Math.round(parseIso6709("-3352+15113").latitude * 100) / 100, -33.87);
  assert.equal(parseIso6709("x"), null);
  const dir = await mkdtemp(path.join(os.tmpdir(), "tz-"));
  try {
    const zoneTab = path.join(dir, "zone.tab");
    await writeFile(zoneTab, "# comment\nIN\t+2232+08822\tAsia/Kolkata\nUS\t+404251-0740023\tAmerica/New_York\tEastern\n");
    await symlink("/usr/share/zoneinfo/America/New_York", path.join(dir, "localtime"));
    const place = await timezoneLocation({ zoneTab, localtime: path.join(dir, "localtime") });
    assert.equal(place.label, "New York");
    assert.equal(place.source, "timezone");
    assert.ok(place.accuracy >= 100000, "approximate");
    assert.ok(Math.abs(place.latitude - 40.714) < 0.01 && Math.abs(place.longitude + 74.006) < 0.01);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the desktop carries requests to the server and the answer back to the shell", async () => {
  const posted = [];
  const calls = [];
  const bridge = new SitePermissionBridge({
    target: null,
    post: (message) => posted.push(message),
    rpc: async (method, params) => {
      calls.push([method, params]);
      if (method === "SitePermissionsRpc.request") return { ok: true, decision: "always" };
      if (method === "SitePermissionsRpc.location") return { ok: true, latitude: 12.97, longitude: 77.59, accuracy: 500000 };
      return { ok: true };
    },
  });
  await bridge.answer({ requestId: "site-perm-1", appId: "web.omnix", appName: "Omnix", origin: "https://omnix.appmage.online", kind: "camera" });
  assert.deepEqual(posted.at(-1), { action: "site_permission_response", requestId: "site-perm-1", decision: "always" });
  await bridge.locate({ requestId: "location-1" });
  assert.deepEqual(posted.at(-1), { action: "location_response", requestId: "location-1", latitude: 12.97, longitude: 77.59, accuracy: 500000 });
  const notif = await bridge.notify({ appId: "web.omnix", appName: "Omnix", origin: "https://omnix.appmage.online", title: "New message", body: "Hi" });
  assert.deepEqual(notif, { title: "New message", text: "Hi", appName: "Omnix", appId: "web.omnix", category: "web-page" });
  assert.equal(calls.at(-1)[0], "NotificationRpc.receiveNotification");
  // A failure is a denial, never an allow.
  const failing = new SitePermissionBridge({ target: null, post: (message) => posted.push(message), rpc: async () => { throw new Error("down"); } });
  await failing.answer({ requestId: "site-perm-2", kind: "camera" });
  assert.deepEqual(posted.at(-1), { action: "site_permission_response", requestId: "site-perm-2", decision: "deny" });
  await failing.locate({ requestId: "location-2" });
  assert.equal(posted.at(-1).error, "Location is not available");
});

test("the shell takes answers only from the desktop page", async () => {
  const { readFile } = await import("node:fs/promises");
  // Every action is looked up in this list before it runs (check-shell-bridge.mjs and bridge_policy.rs hold that).
  const policy = await readFile(new URL("../../../shell/src/bridge_policy.rs", import.meta.url), "utf8");
  for (const action of ["site_permission_response", "location_response"]) assert.match(policy, new RegExp(`action\\("${action}", &\\[Desktop\\], false\\)`, "u"));
});

test("Settings lists the Browser's saved answers and takes one back", () => {
  const storage = new Map([["appmage.browser.permissions", JSON.stringify({ "https://maps.example": { geolocation: true, camera: false } })]]);
  const local = { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) };
  assert.deepEqual(AppPermissionsPanel.browserDecisions(local), [
    { origin: "https://maps.example", kind: "camera", allow: false },
    { origin: "https://maps.example", kind: "geolocation", allow: true },
  ]);
  AppPermissionsPanel.forgetBrowserDecision("https://maps.example", "geolocation", local);
  assert.deepEqual(JSON.parse(storage.get("appmage.browser.permissions")), { "https://maps.example": { camera: false } });
});
