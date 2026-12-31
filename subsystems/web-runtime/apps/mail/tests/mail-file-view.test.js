// The window over Mail that shows a mail kept as a file (docs/usage.md R15).
import test from "node:test";
import assert from "node:assert/strict";
import { MailFileView } from "../src/client/components/MailFileView.js";
import { openScreen, ScreenElement } from "./helpers/composer-screen.js";

const MAIL = { name: "plan.eml", path: "/home/me/plan.eml", from: { name: "<i>Ann</i>", address: "ann@example.test" }, to: [{ name: "", address: "me@example.com" }], cc: [], subject: "<b>Plan</b>", date: "2024-01-02T10:00:00.000Z", messageIdHeader: "<x@example.test>",
  bodyHtml: '<p>Hi</p><img src="cid:p1">', bodyText: "Hi", attachments: [{ filename: "p.png", cid: "p1", inline: true, sizeBytes: 3 }, { filename: "../a.pdf", sizeBytes: 3 }], pictures: { p1: "data:image/png;base64,UE5H" } };
const frame = (shown) => ({ document: (m) => { shown.push(m); return "DOC"; }, guard() {}, date: String, size: String });

test("everything the file says is text, its own pictures are in, and its text sits in the closed frame", async () => {
  const screen = await openScreen((method) => (method === "MailRpc.readMailFile" ? MAIL : { path: "/home/me/Downloads/a.pdf", name: "a.pdf" })), shown = [];
  try {
    globalThis.document.activeElement = new ScreenElement("button");
    const view = new MailFileView(screen.store, frame(shown));
    assert.equal(await view.open(MAIL.path), true);
    const html = view.container.innerHTML;
    assert.ok(html.includes("&lt;b&gt;Plan") && html.includes("&lt;i&gt;Ann") && !html.includes("<b>Plan"));
    assert.match(html, /sandbox="allow-same-origin"/u);
    assert.match(shown[0].bodyHtml, /src="data:image\/png;base64,UE5H"/u);
    assert.deepEqual([...html.matchAll(/data-file="(\d+)"/gu)].map((m) => m[1]), ["1"], "a picture of the text is no file to save");
    assert.equal((await view.saveFile(1)).name, "a.pdf");
    assert.deepEqual(screen.called("MailRpc.saveMailFileAttachment"), [{ path: MAIL.path, index: 1 }]);
    await screen.store.closeComposer({ save: false });
    await view.container.querySelector("#mail-file-reply").click(); await screen.settle(5);
    const { draft } = screen.store.getState().composer;
    assert.deepEqual([draft.to.map((t) => t.address), draft.inReplyTo, view.isOpen], [["ann@example.test"], "<x@example.test>", false]);
  } finally { screen.leave(); }
});

test("a file that is no mail opens nothing and says why, never in raw words", async () => {
  for (const [error, text] of [[Object.assign(new Error("This file is not a mail."), { code: "MAIL_FILE_NOT_MAIL" }), "This file is not a mail."], [new Error("EACCES"), "This file could not be opened."]]) {
    const screen = await openScreen((method) => { if (method === "MailRpc.readMailFile") throw error; return {}; });
    try {
      const view = new MailFileView(screen.store, frame([]));
      assert.deepEqual([await view.open("/x"), view.isOpen, screen.store.getState().actionReport.notice], [false, false, text]);
    } finally { screen.leave(); }
  }
});
