// A choice made in Open With ("Always open .log files with Text Editor") was saved under text/x-log, which no
// Default Apps category shows, so it could be neither seen nor undone in Settings (2026-12-17).
import test from "node:test";
import assert from "node:assert/strict";
import { savedChoices, shownCategories } from "../src/client/components/panels/DefaultAppsPanel.js";

const apps = [
  { id: "org.appmage.TextEditor", name: "Text Editor", mimeTypes: ["text/plain"] },
  { id: "org.appmage.Photos", name: "Photos", mimeTypes: ["image/png"] },
  { id: "vim", name: "Vim", mimeTypes: ["text/plain"] }
];
const categories = [{ mime: "text/plain", secondaryMimes: ["application/json"] }, { mime: "text/html", schemes: ["x-scheme-handler/http"] }];

test("a per-type choice outside the categories is listed with the apps that open that type", () => {
  const rows = savedChoices({ "text/x-log": "vim", "text/plain": "org.appmage.TextEditor", "application/json": "vim", "x-scheme-handler/http": "b" }, categories, apps);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].mime, "text/x-log");
  assert.deepEqual(rows[0].exts, ["log"]);
  assert.equal(rows[0].appId, "vim");
  assert.deepEqual(rows[0].apps.map((app) => app.id), ["org.appmage.TextEditor", "vim"], "Photos cannot open a log");
});

test("a choice for an app that doesn't open the type any more is shown as not working, not as the one in use", () => {
  const [row] = savedChoices({ "text/x-log": "org.appmage.Photos" }, categories, apps);
  assert.deepEqual([row.outdated, row.apps.map((app) => app.id)], ["Photos", ["org.appmage.TextEditor", "vim"]]);
  assert.equal(savedChoices({ "text/x-log": "vim" }, categories, apps)[0].outdated, null);
});

// Chat opens no Telegram or Signal links, so choosing Chat for messaging must not claim them, also not through
// categories saved by an earlier version.
test("no category offers Telegram or Signal links, also not a saved one", () => {
  const saved = [{ label: "Messaging & Chat", mime: "x-scheme-handler/whatsapp", schemes: ["x-scheme-handler/tg", "x-scheme-handler/signal"] }, { label: "Mine", mime: "text/x-log" },
    { label: "Web", mime: "text/html", schemes: ["x-scheme-handler/http"] }];
  for (const categories of [shownCategories(null), shownCategories([]), shownCategories(saved)]) assert.doesNotMatch(JSON.stringify(categories), /x-scheme-handler\/(tg|signal)/u);
  assert.deepEqual(shownCategories(saved)[2], saved[2]);
  assert.equal(shownCategories(saved).length, 3);
});
