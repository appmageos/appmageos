// Templates and several signatures (Mail usage.md W13, W18) with the real service and database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { withMail } from "./helpers/mail-service.js";
import { fakeGmail } from "./helpers/fake-gmail.js";

test("W18: templates are kept, replaced only by their id, listed by name, and survive a restart", () => withMail(async (home) => {
  const s = await home.start(), names = async (service) => (await service.getTemplates()).templates.map((t) => t.name);
  const b = await s.saveTemplate({ name: "  Thank   you ", subject: "Thanks", bodyText: "Dear <you>\nline & line\n\nBye" });
  assert.deepEqual([b.name, b.bodyHtml], ["Thank you", "<p>Dear &lt;you&gt;<br>line &amp; line</p><p>Bye</p>"]);
  await s.saveTemplate({ name: "Offer", bodyHtml: "<p>Offer</p>" });
  await assert.rejects(s.saveTemplate({ name: "thank YOU", bodyText: "x" }), { code: "MAIL_TEMPLATE_EXISTS" });
  await assert.rejects(s.saveTemplate({ name: " ", bodyText: "x" }), { code: "MAIL_TEMPLATE_NAME" });
  await assert.rejects(s.saveTemplate({ name: "Empty", bodyText: " \n " }), { code: "MAIL_TEMPLATE_EMPTY" });
  await assert.rejects(s.saveTemplate({ id: "gone", name: "x", bodyText: "x" }), { code: "MAIL_TEMPLATE_GONE" });
  await s.saveTemplate({ id: b.id, name: "Thank you", bodyText: "New" });
  await s.storage.close();
  const next = await home.start();
  assert.deepEqual(await names(next), ["Offer", "Thank you"]);
  assert.equal((await next.getTemplates()).templates[1].bodyHtml, "<p>New</p>");
  await next.deleteTemplate({ id: b.id });
  await assert.rejects(next.deleteTemplate({ id: b.id }), { code: "MAIL_TEMPLATE_GONE" });
  assert.deepEqual(await names(next), ["Offer"]);
}));

test("W13: more signatures of an account are kept beside the one used by itself, and don't touch it", () => withMail(async (home) => {
  home.useGmail(fakeGmail());
  const s = await home.start();
  await s.setSettings({ accountId: "acc_1", signature: "Ada" });
  await s.setSettings({ accountId: "acc_1", moreSignatures: [{ name: " Short ", text: "A.\r\nL.\n\n" }, { name: "Blank", text: " " }] });
  const settings = await s.getSettings();
  assert.deepEqual([settings.signatures.acc_1, settings.moreSignatures.acc_1], ["Ada", [{ name: "Short", text: "A.\nL." }]]);
  const [account] = (await s.getInboxes()).accounts;
  assert.deepEqual([account.signature, account.moreSignatures], ["Ada", [{ name: "Short", text: "A.\nL." }]]);
  await assert.rejects(s.setSettings({ accountId: "nobody", moreSignatures: [] }), { code: "NO_MAIL_ACCOUNT" });
}));
