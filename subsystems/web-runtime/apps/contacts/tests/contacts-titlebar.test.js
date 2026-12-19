// Contacts: search in the centre, Sync and New contact trailing. Each bar item is a
// contacts command (no bar-only path), the sidebar's Sync/New Contact and the list's search field
// are gone, and the real declaration fits at 1200 and 400 px in both directions.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ContactsStateStore } from "../src/client/ContactsStateStore.js";
import { contactsComponent, destroyContactsComponent } from "./helpers/contacts-component-fixture.js";
import { clickEveryTitlebarItem } from "../../system-ui-server/tests/helpers/titlebar-clicks.js";
import { findChrome, measureTitlebar, layoutProblems } from "../../system-ui-server/tests/helpers/titlebar-layout.js";

const app = () => contactsComponent(new ContactsStateStore({ rpc: async () => ({}) }));

test("every Contacts title bar item runs its own contacts command", async () => {
  const component = app();
  try {
    const clicks = await clickEveryTitlebarItem(component, { query: "ana" });
    assert.deepEqual(clicks.map(c => [c.item, c.ran]), [
      ["contacts.search.set", ["contacts.search.set", { query: "ana" }]],
      ["contacts.sync.now", ["contacts.sync.now", {}]],
      ["contacts.editor.open", ["contacts.editor.open", {}]]
    ]);
    assert.ok(clicks.every(c => c.count === 1));
  } finally { destroyContactsComponent(component); }
});

test("contacts.editor.open opens the editor and creates nothing", async () => {
  const component = app();
  try {
    const done = await component.applicationContract.execute("contacts.editor.open", {});
    assert.equal(done.verification.passed, true);
    assert.deepEqual(done.result, { opened: true, created: false });
    assert.equal(component.store.getState().modalData, null);
  } finally { destroyContactsComponent(component); }
});

test("the sidebar's Sync and New Contact and the list's search field are gone", async () => {
  const read = (file) => readFile(new URL(`../src/client/components/${file}`, import.meta.url), "utf8");
  assert.ok(!(await read("ContactsSidebar.js")).includes("btn-sidebar-new-contact"));
  assert.ok(!(await read("ContactsSidebar.js")).includes('id="btn-sidebar-sync-now"'));
  assert.ok(!(await read("ContactsListPane.js")).includes("contact-search-input"));
});

const chrome = await findChrome();
test("Contacts' title bar fits at 1200 and 400 px, in both directions", { skip: !chrome && "no headless Chrome", timeout: 60_000 }, async () => {
  const component = app();
  try {
    const stills = process.env.TITLEBAR_STILLS || null;
    const ltr = await measureTitlebar(chrome, component.titlebarSpec(), { appName: "Contacts", stills, name: "contacts" });
    const rtl = await measureTitlebar(chrome, component.titlebarSpec(), { appName: "Contacts", widths: [400], dir: "rtl", stills, name: "contacts" });
    for (const [width, result] of [...Object.entries(ltr), ["400-rtl", rtl[400]]]) assert.deepEqual(layoutProblems(result, parseInt(width, 10)), [], `${width}: ${JSON.stringify(result)}`);
    assert.deepEqual(ltr[1200].steps, []);
    assert.ok(ltr[400].searchIcon > 0 && !ltr[400].search, `at 400 px the search is an icon (${ltr[400].steps})`);
  } finally { destroyContactsComponent(component); }
});
