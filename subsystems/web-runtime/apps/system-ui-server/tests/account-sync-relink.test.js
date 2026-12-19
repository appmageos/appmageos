// sync-p1 review: each first-linked category is persisted when it completes, so an interrupted
// relink never adopts a category again (which would overwrite an edit made since).
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { withHomes, computer, fakePortal, fakeSettings, DEFAULTS } from "./helpers/sync-harness.js";
import { memoryStore } from "../src/server/creations/PublisherKeys.js";
import { loadSettingsSchema, portableSettings } from "../src/server/helpers/os-config/SettingsSchema.js";

async function setup(home) {
  const portal = fakePortal();
  const accountValues = DEFAULTS();
  accountValues.appearance.accent = "#account";
  accountValues.keyboard.launcher = "<super> KEY_A";
  const a = await computer({ portal, home: path.join(home, "a"), settings: fakeSettings(accountValues) });
  await a.setSync({ on: true });
  const groups = portableSettings(await loadSettingsSchema());
  const order = [...new Set(groups.map((g) => g.category))].filter((c) => ["appearance", "keyboard"].includes(c));
  return { portal, order, a };
}

test("a relink interrupted after one category resumes with the rest; an edit made in between survives", () => withHomes(async (home) => {
  const { portal, order, a } = await setup(home);
  const [first, second] = order;
  assert.ok(first && second);
  const bSettings = fakeSettings(DEFAULTS());
  const keyStore = memoryStore();
  const b = await computer({ portal, keyStore, home: path.join(home, "b"), settings: bSettings });
  await b.useSyncCode((await a.syncCode()).code);
  let failSecond = true;
  portal.fail = (collection) => (failSecond && collection === `settings-${second}` ? Object.assign(new Error("offline"), { code: "SYNC_OFFLINE" }) : null);
  await b.setSync({ on: true }).catch(() => {});
  await assert.rejects(b.syncSettings());
  const firstKey = first === "appearance" ? ["appearance", "accent"] : ["keyboard", "launcher"];
  const firstAccount = first === "appearance" ? "#account" : "<super> KEY_A";
  assert.equal(bSettings.groups[firstKey[0]][firstKey[1]], firstAccount, "the first category adopted the account's value");
  // Restart (a new service on the same home), then the person edits the completed category.
  const b2 = await computer({ portal, keyStore, home: path.join(home, "b"), settings: bSettings });
  await bSettings.apply(firstKey[0], { [firstKey[1]]: "edited-here" });
  failSecond = false;
  await b2.syncSettings();
  assert.equal(bSettings.groups[firstKey[0]][firstKey[1]], "edited-here", "not adopted again");
  const secondKey = second === "appearance" ? ["appearance", "accent", "#account"] : ["keyboard", "launcher", "<super> KEY_A"];
  assert.equal(bSettings.groups[secondKey[0]][secondKey[1]], secondKey[2], "the interrupted category was adopted");
  const st = await b2.loadState();
  assert.equal(Boolean(st.adopt?.all || st.adopt?.[first] || st.adopt?.[second]), false, "nothing left to adopt");
}));

test("an interrupted first apply of a category is redone on the next run", () => withHomes(async (home) => {
  const { portal, order, a } = await setup(home);
  const bSettings = fakeSettings(DEFAULTS());
  const realApply = bSettings.apply;
  let failOnce = true;
  bSettings.apply = async (group, changes) => { if (failOnce && group === "keyboard") { failOnce = false; throw new Error("settings busy"); } return realApply(group, changes); };
  const keyStore = memoryStore();
  const b = await computer({ portal, keyStore, home: path.join(home, "b"), settings: bSettings });
  await b.useSyncCode((await a.syncCode()).code);
  await b.setSync({ on: true }).catch(() => {});
  await b.syncSettings().catch(() => {});
  const b2 = await computer({ portal, keyStore, home: path.join(home, "b"), settings: bSettings });
  await b2.syncSettings();
  assert.equal(bSettings.groups.keyboard.launcher, "<super> KEY_A");
  assert.equal(bSettings.groups.appearance.accent, "#account");
  void order;
}));
