import { rm } from "node:fs/promises";
// "Found while filming" and known items (sync-p1, 2026-12-13), plus the first-link
// rule (2026-12-13): signing in makes this login like the person's saved setup.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fakePortal, fakeSettings, DEFAULTS, computer, withHomes, pair } from "./helpers/sync-harness.js";
import { runAsAgent } from "../src/server/helpers/agent-actor.js";

// Filming s10b: the periodic pull didn't apply a test laptop's theme on the VM in 180 s while a manual
// syncNow did. syncNow pulls settings directly; the quick tick first pulled copied text and key
// requests, and any failure there (a portal hiccup on one collection) ended the tick before settings.
test("the quick tick still pulls settings when copied text or key requests fail", () => withHomes(async (home) => {
  const { portal, first, second, a, b } = await pair(home);
  await second.setSync({ kinds: { clipboard: true } });
  a.groups.appearance.theme = "light";
  await first.syncSettings();
  portal.fail = (collection) => (collection === "clipboard" || collection === "keyreq" ? Object.assign(new Error("portal hiccup"), { code: "SYNC_PORTAL_REFUSED" }) : null);
  second.settingsPulledAt = 0;
  await second.fastTick();
  assert.equal(b.groups.appearance.theme, "light", "the theme arrives at the quick tick");
}));

// Unconfirmed: the appHash check might skip a value that returns to an earlier setting.
test("a setting that goes back to an earlier value still syncs, after a quick or a background pull", () => withHomes(async (home) => {
  const { first, second, a, b } = await pair(home);
  a.groups.appearance.theme = "light";
  await first.syncSettings();
  second.settingsPulledAt = 0;
  await second.fastTick();
  assert.equal(b.groups.appearance.theme, "light");
  b.groups.appearance.theme = "dark"; // back to what it was before
  await second.syncSettings();
  await first.syncSettings();
  assert.equal(a.groups.appearance.theme, "dark");
  // The same through the background sync.
  a.groups.appearance.accent = "#22c55e";
  await first.syncSettings();
  await second.backgroundTick();
  assert.equal(b.groups.appearance.accent, "#22c55e");
  b.groups.appearance.accent = "#3b82f6";
  await second.syncSettings();
  await first.syncNow();
  assert.equal(a.groups.appearance.accent, "#3b82f6");
}));

// On first link the account's saved values win; local differences are not pushed over it.
test("first link: the account's saved values win; this login's different values are not pushed", () => withHomes(async (home) => {
  const portal = fakePortal();
  const a = fakeSettings(DEFAULTS());
  a.groups.appearance.accent = "#005fb8";
  const first = await computer({ portal, home: path.join(home, "a"), settings: a });
  await first.setSync({ on: true });
  const b = fakeSettings(DEFAULTS());
  b.groups.appearance.accent = "#ff0000"; // chosen on this login before it linked
  const second = await computer({ portal, home: path.join(home, "b"), settings: b });
  await second.useSyncCode((await first.syncCode()).code);
  await second.setSync({ on: true });
  assert.equal(b.groups.appearance.accent, "#005fb8");
  const adopt = b.applied.find((x) => x.group === "appearance");
  assert.equal(adopt.changes.accent, "#005fb8", "saved as a sync change (the settings history keeps the old value)");
  await first.syncSettings();
  assert.equal(a.groups.appearance.accent, "#005fb8", "the other login is not changed");
}));

test("turning sync back on adopts the account again; changes made while it was off stay here only", () => withHomes(async (home) => {
  const { first, second, a, b } = await pair(home);
  await second.setSync({ on: false });
  b.groups.appearance.accent = "#ff0000";
  await second.setSync({ on: true });
  assert.equal(b.groups.appearance.accent, a.groups.appearance.accent, "the saved setup wins on re-link");
  await first.syncSettings();
  assert.notEqual(a.groups.appearance.accent, "#ff0000");
  // After that, changes go both ways again.
  b.groups.appearance.accent = "#14b8a6";
  await second.syncSettings();
  await first.syncSettings();
  assert.equal(a.groups.appearance.accent, "#14b8a6");
}));

test("the first computer to sync a category sends its values", () => withHomes(async (home) => {
  const portal = fakePortal();
  const a = fakeSettings(DEFAULTS());
  a.groups.appearance.accent = "#005fb8";
  const first = await computer({ portal, home: path.join(home, "a"), settings: a });
  await first.setSync({ on: true });
  assert.ok(portal.live("settings-appearance").some((r) => r.id === "appearance.accent"));
}));

async function asking(home, notes) {
  const { portal, first, second } = await pair(home, { extraA: { notes } });
  const third = await computer({ portal, home: path.join(home, "c"), settings: fakeSettings(DEFAULTS()) });
  await third.setSync({ on: true });
  await first.keyRequests();
  await third.checkKeyGrant();
  return { portal, first, second, third };
}

test("a key request already notified is notified again after a restart, once", () => withHomes(async (home) => {
  const notes = [];
  const { portal, first } = await asking(home, notes);
  await first.fastTick();
  assert.equal(notes.filter((n) => /Allow .* to sync\?/u.test(n.title)).length, 1);
  await first.fastTick();
  assert.equal(notes.filter((n) => /Allow/u.test(n.title)).length, 1, "not again in the same run");
  await first.destroy();
  const restarted = await computer({ portal, home: path.join(home, "a"), settings: fakeSettings(DEFAULTS()), notes });
  restarted.keyStoreOverride = first.keyStoreOverride;
  await restarted.fastTick();
  assert.equal(notes.filter((n) => /Allow/u.test(n.title)).length, 2, "the restart lost the notification; it is shown again");
  await restarted.fastTick();
  assert.equal(notes.filter((n) => /Allow/u.test(n.title)).length, 2);
}));

test("the Assistant (or a stored automation) can't allow another computer", () => withHomes(async (home) => {
  const { first } = await asking(home, []);
  const [request] = (await first.keyRequests()).requests;
  assert.ok(request);
  for (const actor of ["assistant", "automation"]) {
    await assert.rejects(runAsAgent(() => first.approveKeyRequest(request), actor), (e) => e.code === "HUMAN_ONLY");
  }
  assert.equal((await first.approveKeyRequest(request)).ok, true, "the person can");
}));

test("a computer that keeps asking for the key gets one notification, replaced, not one per request", () => withHomes(async (home) => {
  const notes = [];
  const { first, third } = await asking(home, notes);
  await first.fastTick();
  for (let renewal = 0; renewal < 3; renewal++) {
    // The request expired: the asking computer sends a fresh one, as it does every ten minutes.
    await rm(third.handoverFile(), { force: true });
    await third.requestKeyWith(await third.portal());
    await first.keyRequests();
    await third.checkKeyGrant();
    await first.fastTick();
  }
  const asks = notes.filter((n) => /Allow .* to sync\?/u.test(n.title));
  assert.equal(asks.length, 4, "each renewed request updates the code");
  assert.equal(new Set(asks.map((n) => n.id)).size, 1, "always the same notification");
  assert.equal(asks.filter((n) => n.toast !== false).length, 1, "it pops up once");
}));
