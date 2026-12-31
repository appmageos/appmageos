// Virtual machines and Android are kept apart from this computer by default. Where our earlier default was in use, an
// administrator is told once (firewall-and-supernet-routing-policy.md, "Guests of this computer").
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { NOTICE_BUTTON, NOTICE_TEXT, NOTICE_TITLE, tellGuestAccess } from "../src/server/desktop/GuestAccessNotice.js";

function session({ reset = true, administrator = true, language = "en_US.UTF-8", fails = false } = {}) {
  const stored = { locale: { language } };
  const notices = [];
  const options = {
    user: { username: "a" },
    config: {
      getSettingsStrict: async (group) => stored[group] || {},
      updateSettingsStrict: async (group, change) => { stored[group] = change(stored[group] || {}); },
    },
    administrator: async () => administrator,
    policy: async () => ({ hostAccessReset: reset }),
    notify: async (notice) => { if (fails) throw new Error("not shown"); notices.push(notice); },
  };
  return { notices, stored, tell: () => tellGuestAccess(options) };
}

test("the notice is shown once and its button opens Firewall", async () => {
  const s = session();
  assert.equal(await s.tell(), true);
  assert.equal(await s.tell(), false);
  assert.equal(s.notices.length, 1);
  assert.deepEqual(s.notices[0].actions, [{ id: "open-firewall", label: NOTICE_BUTTON, rpc: "FirewallRpc.openSettings" }]);
});

test("nobody is told without a changed setting, and only administrators, who can change it", async () => {
  for (const options of [{ reset: false }, { reset: null }, { reset: true, administrator: false }]) {
    const s = session({ reset: false, ...options });
    assert.equal(await s.tell(), false);
    assert.deepEqual(s.notices, []);
    assert.equal(s.stored["guest-access-notice"], undefined);
  }
});

test("a notice that could not be shown is shown at the next start", async () => {
  const s = session({ fails: true });
  await assert.rejects(s.tell(), /not shown/);
  assert.equal(s.stored["guest-access-notice"], undefined);
});

test("the notice is in the person's language", async () => {
  for (const language of ["es", "ar", "ta", "hi"]) {
    const table = JSON.parse(await readFile(new URL(`../src/client/i18n/${language}.json`, import.meta.url), "utf8"));
    const s = session({ language: `${language}_XX.UTF-8` });
    await s.tell();
    assert.deepEqual([s.notices[0].title, s.notices[0].text, s.notices[0].actions[0].label], [NOTICE_TITLE, NOTICE_TEXT, NOTICE_BUTTON].map((text) => table[text]));
    assert.notEqual(s.notices[0].title, NOTICE_TITLE);
  }
});
