// Phone: the view is the title and the calling account is a title bar menu. Each row
// is phone.account.select (no bar-only path), the in-page toolbar and account picker are gone,
// and the real declaration fits at 1200 and 400 px in both directions.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { OsPhoneApp } from "../src/client/components/OsPhoneApp.js";
import { clickEveryTitlebarItem } from "../../system-ui-server/tests/helpers/titlebar-clicks.js";
import { findChrome, measureTitlebar, layoutProblems } from "../../system-ui-server/tests/helpers/titlebar-layout.js";

function withDocument(callback) {
  const prior = { document: globalThis.document, window: globalThis.window };
  globalThis.document = { getElementById: () => null, createElement: () => ({}), head: { appendChild() {} }, removeEventListener() {} };
  globalThis.window = undefined;
  try { return callback(); } finally { globalThis.document = prior.document; globalThis.window = prior.window; }
}

const ACCOUNTS = [{ accountId: "acc-1", label: "Work SIP", state: "REGISTERED" }, { accountId: "acc-2", label: "Home", state: "UNREGISTERED" }];

function phone() {
  const app = withDocument(() => new OsPhoneApp({}));
  const rpcCalls = [];
  app.rpc = async (method, args) => { rpcCalls.push({ method, args }); return {}; };
  app.render = () => {};
  app.t = key => key;
  app.accounts = ACCOUNTS.map(account => ({ ...account }));
  app.commands = app.initializeCapabilities();
  app.markCapabilitiesReady();
  return { app, rpcCalls };
}

test("Phone's title bar: the view title, and an account menu whose rows run phone.account.select", async () => {
  const { app, rpcCalls } = phone();
  const spec = app.titlebarSpec();
  assert.equal(spec.title.text(), "Dialpad");
  app.view = "voicemail";
  assert.equal(spec.title.text(), "Voicemail");
  assert.equal(spec.trailing[0].label(), "Work SIP · Ready", "with no saved choice the first account is shown, as before");
  assert.equal(spec.trailing[0].icon(), "telephone");
  for (const state of ["AUTH_REQUIRED", "TLS_ERROR", "SERVER_UNREACHABLE", "something new"]) {
    app.accounts[0].state = state;
    assert.doesNotMatch(spec.trailing[0].label(), /[A-Z]{3}_|new|· $/u, "words, not the service's own state");
  }
  app.accounts[0].state = "REGISTERED";
  const clicks = await clickEveryTitlebarItem(app);
  assert.deepEqual(clicks.map(c => [c.item, c.ran]), [
    ["phone.account/acc-1", ["phone.account.select", { accountId: "acc-1" }]],
    ["phone.account/acc-2", ["phone.account.select", { accountId: "acc-2" }]],
    ["phone.account/phone.accounts", ["phone.accounts.open", {}]]
  ]);
  const done = await app.applicationContract.execute("phone.account.select", { accountId: "acc-2" });
  assert.equal(done.verification.passed, true);
  assert.ok(rpcCalls.some(call => call.method === "AccountRpc.setDefault" && call.args.accountId === "acc-2" && call.args.service === "voip"));
  assert.deepEqual(spec.trailing[0].items().filter(row => row.checked).map(row => row.checked()), [false, true]);
  assert.equal(spec.trailing[0].icon(), "telephone-x");
  await assert.rejects(app.applicationContract.execute("phone.account.select", { accountId: "nope" }), /calling account|TARGET_NOT_FOUND/u);
  app.accounts = [];
  assert.equal(spec.trailing[0].label(), "No SIP account");
  assert.deepEqual(spec.trailing[0].items().map(row => [row.command, row.label]), [["phone.accounts.open", "Add a phone account"]]);
});

test("a calling account whose choice could not be saved is not shown as chosen", async () => {
  const { app } = phone();
  app.selectedAccountId = "acc-1";
  app.rpc = async () => { throw new Error("EROFS"); };
  await assert.rejects(app.applicationContract.execute("phone.account.select", { accountId: "acc-2" }));
  assert.equal(app.selectedAccountId, "acc-1");
});

test("Phone's in-page toolbar and account picker are gone", async () => {
  const source = await readFile(new URL("../src/client/components/OsPhoneApp.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /class="phone-toolbar"|data-account\b/u);
  assert.match(source, /titlebar: \(app\) => app\.titlebarSpec\(\)/u);
});

test("Phone's title bar fits at 1200 and 400 px, in both directions", { timeout: 60_000 }, async (t) => {
  const chrome = await findChrome();
  if (!chrome) { t.skip("no headless Chrome"); return; }
  const { app } = phone();
  app.selectedAccountId = "acc-1"; app.view = "recents";
  const stills = process.env.TITLEBAR_STILLS || null;
  const ltr = await measureTitlebar(chrome, app.titlebarSpec(), { appName: "Phone", stills, name: "phone" });
  const rtl = await measureTitlebar(chrome, app.titlebarSpec(), { appName: "Phone", widths: [400], dir: "rtl", stills, name: "phone" });
  for (const [width, result] of [...Object.entries(ltr), ["400-rtl", rtl[400]]]) assert.deepEqual(layoutProblems(result, parseInt(width, 10)), [], `${width}: ${JSON.stringify(result)}`);
  assert.deepEqual(ltr[1200].steps, []);
});
