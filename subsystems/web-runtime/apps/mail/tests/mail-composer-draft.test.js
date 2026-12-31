import test from "node:test";
import assert from "node:assert/strict";
import { MailComposerModal, DRAFT_SOURCES_NOTE } from "../src/client/components/MailComposerModal.js";

// s01 (2026-12-10): "Finish this for me." with a half-written draft open; the Assistant could not read what the draft
// said and asked which mail was meant. The open draft is read and written like the person typing in it.
// The sanitiser every page loads at its start.
globalThis.window = { ...globalThis.window, DOMPurify: { addHook() {}, removeHook() {}, sanitize: (html) => html } };
function composer(text) {
  const subject = { value: "Launch evening venue for 3 February" };
  let html = "";
  const editor = { getText: () => text, getHTML: () => html, commands: { setContent: (h) => { html = h; text = h.replace(/<br>/g, "\n").replace(/<\/p><p>/g, "\n\n").replace(/<[^>]+>/g, ""); } } };
  const m = Object.create(MailComposerModal.prototype);
  let saves = 0;
  Object.assign(m, {
    store: { signatureOf: () => "", signaturesOf: () => [], getState: () => ({ composer: { isOpen: true, draft: { to: [{ address: "priya.quellmar@example.com" }], subject: subject.value } } }) },
    container: { querySelector: sel => (sel === "#composer-editor" ? {} : sel === "#composer-subject-input" ? subject : null) },
    tiptapEditor: editor, _scheduleAutoSave: () => { saves++; },
  });
  return { m, html: () => html, saves: () => saves, subject };
}

test("the open draft reads back recipients, subject and the text written so far", () => {
  const { m } = composer("Hi Priya, for the launch evening I'm leaning towards");
  assert.deepEqual(m.readOpenDraft(), { draftId: null, accountId: null, to: ["priya.quellmar@example.com"], cc: [], bcc: [], attachments: [], subject: "Launch evening venue for 3 February", body: "Hi Priya, for the launch evening I'm leaning towards", truncated: false, next: DRAFT_SOURCES_NOTE });
  assert.match(DRAFT_SOURCES_NOTE, /browser\.tabs.*browser\.page\.read/u, "s01 2026-12-11: the venues it needed were in Browser tabs it never read");
});

test("writing the open draft sets its text and subject, escapes it, and saves through the composer's autosave", async () => {
  const c = composer("Hi Priya,");
  const out = await c.m.writeOpenDraft({ body: "Hi Priya,\n\nHarbourline Hall <fits 80>.\nParking too.", subject: "Venue: Harbourline Hall" });
  assert.equal(c.html(), "<p>Hi Priya,</p><p>Harbourline Hall &lt;fits 80&gt;.<br>Parking too.</p>");
  assert.equal(c.subject.value, "Venue: Harbourline Hall");
  assert.equal(c.saves(), 1);
  assert.ok(out.updated !== false && !JSON.stringify(out).includes("Harbourline Hall <"), "the answer carries no text of the mail");
  assert.equal(out.subject, "Venue: Harbourline Hall");
  assert.equal(out.next, undefined, "the written draft comes back without the reading note");
});
