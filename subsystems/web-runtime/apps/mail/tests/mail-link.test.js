import test from "node:test";
import assert from "node:assert/strict";
import { OsMailApp } from "../src/client/components/OsMailApp.js";
import { MailStateStore } from "../src/client/MailStateStore.js";

function mail() {
  const app = Object.create(OsMailApp.prototype);
  const alerts = [], calls = [];
  app.store = new MailStateStore({ on() {}, off() {} });
  app.store.rpc = async (...call) => { calls.push(call); return {}; };
  app._mailLoaded = true;
  app.t = text => text;
  app.alertDialog = async text => { alerts.push(text); };
  return { app, alerts, calls, draft: () => app.store.getState().composer?.draft };
}
const addresses = list => list.map(person => person.address);

test("a mail link opens the composer filled in, sends nothing and attaches nothing", async () => {
  const { app, calls, draft } = mail();
  assert.equal(await app.openMailFromLink({ to: ["ada@example.org"], cc: ["c@example.org"], bcc: ["b@example.org"], subject: "Hi", body: "<b>x</b>\ny", linkId: "1", attachments: [{ path: "/etc/passwd" }] }), true);
  assert.deepEqual([addresses(draft().to), addresses(draft().cc), addresses(draft().bcc)], [["ada@example.org"], ["c@example.org"], ["b@example.org"]]);
  assert.equal(draft().subject, "Hi");
  assert.equal(draft().bodyText, "<b>x</b>\ny");
  assert.equal(draft().bodyHtml, "", "the text is never taken as markup");
  assert.deepEqual(draft().attachments, []);
  assert.deepEqual(calls, []);
});

test("the same link delivered twice opens once; an open message is saved first, and stays when it can't be", async () => {
  const { app, alerts, draft } = mail();
  await Promise.all([app.openMailFromLink({ to: ["ada@example.org"], linkId: "1" }), app.openMailFromLink({ to: ["ada@example.org"], linkId: "1" })]);
  assert.deepEqual(alerts, []);
  const mine = draft();
  let saved = false;
  app.store.saveOpenDraft = async () => saved;
  assert.equal(await app.openMailFromLink({ to: ["eve@example.org"], linkId: "2" }), false);
  assert.equal(draft(), mine);
  saved = true;
  assert.equal(await app.openMailFromLink({ to: ["eve@example.org"], linkId: "3" }), true);
  assert.deepEqual(addresses(draft().to), ["eve@example.org"]);
});
