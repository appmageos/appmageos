// Mail without room for the copy before its database is changed: it says so, and opens by itself.
import test from "node:test";
import assert from "node:assert/strict";
import { OsMailApp } from "../src/client/components/OsMailApp.js";
import { MailStateStore } from "../src/client/MailStateStore.js";

const waiting = (freeBytes = 3e6) => Object.assign(new Error("Mail is waiting for free space."), { code: "WAITS_TO_OPEN", details: { app: "mail", reason: "NO_SPACE", neededBytes: 40e6, freeBytes } });
const settle = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

function openMail() {
  const listeners = new Map(), calls = [];
  const page = { error: waiting() };
  const store = new MailStateStore({
    socket: { on: (name, fn) => listeners.set(name, fn), off() {} },
    rpc: async (method) => {
      calls.push(method);
      if (page.error) throw page.error;
      return method.endsWith("getInboxes") ? { unified: {}, accounts: [{ accountId: "acc_1" }] } : method.endsWith("getMessages") ? [{ id: "m1", threadId: "t1", subject: "Kept" }] : [];
    }
  });
  store.askAgainMs = 15;
  const overlay = { style: {}, innerHTML: "", querySelector: () => null };
  const app = Object.create(OsMailApp.prototype);
  Object.assign(app, { store, overlayEl: overlay, _mailLoaded: true });
  app.t = (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => values[name]);
  store.subscribe((state) => app._updateOverlay(state));
  return Object.assign(page, { store, app, overlay, calls, changed: (payload) => listeners.get("mail-changed")(payload) });
}

test("Mail says what it waits for instead of asking for an account, keeps the numbers right and opens by itself", async () => {
  const page = openMail();
  try {
    await page.store.loadInitialData();
    assert.deepEqual(page.calls, ["MailRpc.getInboxes"]);
    assert.equal(page.overlay.style.display, "flex");
    const text = page.overlay.innerHTML;
    for (const words of ["Mail is waiting for free space", "It needs 40 MB of free space and 3 MB is free.", "Mail opens by itself", "No mail is lost."]) assert.ok(text.includes(words), words);
    assert.ok(!/account/iu.test(text.replace(/class="[^"]*"/gu, "")));
    assert.equal(page.app.mailIsOpen(), false, "commands are off");
    let opened = false; void page.store.opened().then(() => { opened = true; });
    page.error = waiting(9e6);
    await settle(40);
    assert.ok(page.overlay.innerHTML.includes("9 MB is free"));
    assert.equal(opened, false);
    page.error = null;
    await settle(60);
    assert.equal(page.overlay.style.display, "none");
    assert.deepEqual(page.store.getState().messages.map((m) => m.subject), ["Kept"]);
    assert.deepEqual([opened, page.app.mailIsOpen()], [true, true]);
    const asked = page.calls.filter((c) => c === "MailRpc.getInboxes").length;
    await settle(40);
    assert.equal(page.calls.filter((c) => c === "MailRpc.getInboxes").length, asked, "it stops asking");
  } finally { page.store.destroy(); }
});

test("Mail opens at once when the server says that it is open, and a closed window stops asking", async () => {
  const page = openMail();
  page.store.askAgainMs = 60_000;
  await page.store.loadInitialData();
  page.error = null;
  await page.changed({ action: "opened" }); await settle();
  assert.equal(page.overlay.style.display, "none");
  assert.equal(page.store.getState().messages.length, 1);
  page.store.destroy();
  const other = openMail();
  await other.store.loadInitialData(); other.store.destroy();
  const asked = other.calls.length;
  await settle(40);
  assert.equal(other.calls.length, asked);
});
