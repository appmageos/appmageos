// A choice made in Open With ("Always open .log files with Text Editor") was saved under text/x-log, which no
// Default Apps category shows, so it could be neither seen nor undone in Settings (2026-12-17).
import test from "node:test";
import assert from "node:assert/strict";
import { savedChoices } from "../src/client/components/panels/DefaultAppsPanel.js";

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
