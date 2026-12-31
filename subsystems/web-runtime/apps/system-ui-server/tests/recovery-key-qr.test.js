// While trying AppMageOS the home is memory, so the recovery key screen offers no
// "Save to a file" there (it would be gone after the restart) and shows the key as a QR code to
// scan with a phone. Elsewhere the screen is unchanged.
import test from "node:test";
import assert from "node:assert/strict";
import { openRecoveryKeyReveal } from "../src/client/components/OsRecoveryKeyReveal.js";
import { qrMatrix } from "../src/client/components/qr-code.js";
import * as serverQr from "../src/server/helpers/qr-code.js";

const KEY = "cbfhrcvn-hdbrjjgf-ldglbvfe-dfjtbhul-ihtvcrdr-lhlbgjlj-ntgkuvtu-gcdthufe";

function fakeDom(t) {
  const old = globalThis.document;
  const element = () => ({ addEventListener() {}, focus() {}, remove() {}, setAttribute() {}, appendChild() {}, disabled: false, checked: false });
  let html = "";
  const root = { addEventListener() {},
    set innerHTML(value) { html = value; }, get innerHTML() { return html; },
    querySelector: sel => (sel === '[data-act="save"]' && !html.includes('data-act="save"')) ? null
      : sel === '[data-act="cancel"]' && !html.includes('data-act="cancel"') ? null : element(),
    querySelectorAll: () => [], activeElement: null, appendChild() {},
  };
  globalThis.document = {
    activeElement: null, body: { appendChild() {} }, addEventListener() {}, removeEventListener() {},
    createElement: () => ({ ...element(), attachShadow: () => root }),
  };
  t.after(() => { globalThis.document = old; });
  return () => html;
}

test("in a live session the key is a QR code and there is no Save to a file", t => {
  const html = fakeDom(t);
  openRecoveryKeyReveal({ key: KEY, title: "Your recovery key", qr: true, inMemory: true });
  assert.match(html(), /data-testid="recovery-key-qr"[\s\S]*<svg[^>]*aria-label="Recovery key as a QR code"/);
  assert.doesNotMatch(html(), /data-act="save"/);
  assert.match(html(), /data-act="copy"/); assert.match(html(), /data-act="print"/);
});

test("elsewhere the screen is unchanged: Save to a file, no QR code", t => {
  const html = fakeDom(t);
  openRecoveryKeyReveal({ key: KEY, title: "Your recovery key" });
  assert.match(html(), /data-act="save"/);
  assert.doesNotMatch(html(), /recovery-key-qr|<svg/);
});

test("the QR code holds the key, and the server uses the same encoder", () => {
  assert.equal(qrMatrix(KEY).length, 37, "71 characters fit version 5 at level M");
  assert.equal(serverQr.qrMatrix, qrMatrix);
});

// 2026-12-16: "Show my recovery key" did nothing on the installer's Review. The QR encoder used
// Node's Buffer, which the page (WebKit) does not have, so building the screen threw before it
// opened. The page has no Buffer; neither does this test while it runs.
function withoutBuffer(t) {
  const saved = globalThis.Buffer;
  delete globalThis.Buffer;
  t.after(() => { globalThis.Buffer = saved; });
}

test("the QR code is drawn in a page, which has no Buffer", t => {
  withoutBuffer(t);
  assert.equal(qrMatrix(KEY).length, 37);
  const html = fakeDom(t);
  openRecoveryKeyReveal({ key: KEY, title: "Your recovery key", qr: true, inMemory: true });
  assert.match(html(), /data-testid="recovery-key-qr"[\s\S]*<svg/);
});

test("confirm: false shows the key with no 'I've stored it' and an enabled Hide", t => {
  const html = fakeDom(t);
  openRecoveryKeyReveal({ key: KEY, title: "Your recovery key", confirm: false, allowCancel: true, doneLabel: "Hide" });
  assert.doesNotMatch(html(), /data-act="ack"|I've stored this recovery key/);
  assert.doesNotMatch(html(), /data-act="cancel"/);
  assert.match(html(), /<button type="button" class="primary" data-act="done" >Hide<\/button>/);
});

test("by default the screen still asks the person to confirm they stored a new key", t => {
  const html = fakeDom(t);
  openRecoveryKeyReveal({ key: KEY, title: "Your new recovery key" });
  assert.match(html(), /data-act="ack"/);
  assert.match(html(), /data-act="done" disabled/);
});

test("copy: false (Settings, an encrypted home's key) has no Copy, and keeps Save to a file and Print", t => {
  const html = fakeDom(t);
  openRecoveryKeyReveal({ key: KEY, title: "Your recovery key", confirm: false, copy: false, doneLabel: "Hide" });
  assert.doesNotMatch(html(), /data-act="copy"/);
  assert.match(html(), /data-act="save"/);
  assert.match(html(), /data-act="print"/);
});
