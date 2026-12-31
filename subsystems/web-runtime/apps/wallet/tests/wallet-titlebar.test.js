// Wallet: the selected keyring's name is the title, search is the centre, and the lock
// state and Add Credential trail. Each bar item is a Wallet command (no bar-only path); the one
// exception is Locked, which only goes to the passphrase field (unlocking is human-only). The old
// in-page header is gone, and the real declaration fits at 1200 and 400 px in both directions.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { walletComponent } from "./helpers/wallet-component-fixture.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { clickEveryTitlebarItem } from "../../system-ui-server/tests/helpers/titlebar-clicks.js";
import { findChrome, measureTitlebar, layoutProblems } from "../../system-ui-server/tests/helpers/titlebar-layout.js";

function wallet({ locked = false, name = "Personal" } = {}) {
  const app = walletComponent();
  const node = () => ({ innerHTML: "", appendChild() {}, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, classList: { add() {}, remove() {}, toggle() {} }, style: {} });
  app.keyrings = [{ name, path: "/k/p.db", isDefault: true, locked }];
  app.activeKeyring = app.keyrings[0];
  Object.assign(app, { destroyed: false, t: value => value, sidebarEl: node(), mainEl: node(), modalContainer: node(), log: { info() {}, warn() {}, error() {}, debug() {} }, async alertDialog() {} });
  const controller = Object.create(UiController.prototype);
  Object.assign(controller, { commands: new Map(), controls: new Map(), instanceId: "wallet-controller", generation: 1, register() {}, runtimeContext() { return { controllerInstanceId: this.instanceId, generation: this.generation }; } });
  app.uiController = controller;
  app.initializeCapabilities(); app.markCapabilitiesReady();
  return app;
}

const shownIds = (spec) => [spec.center, ...spec.trailing].filter(item => !item.hidden()).map(item => item.id);

test("every Wallet title bar item runs its own command, with input the command accepts", async () => {
  const app = wallet();
  try {
    const clicks = await clickEveryTitlebarItem(app);
    assert.deepEqual(clicks.map(c => [c.item, c.ran]), [
      ["wallet.search.set", ["wallet.search.set", { query: "probe" }]],
      ["wallet.database.lock", ["wallet.database.lock", {}]],
      ["wallet.database.unlock", null],
      ["wallet.credential.compose.request", ["wallet.credential.compose.request", {}]]
    ]);
    assert.ok(clicks.filter(c => c.command).every(c => c.count === 1), "each click ran exactly one command");
    const unlock = clicks.find(c => c.item === "wallet.database.unlock");
    assert.equal(unlock.humanOnly, true, "unlocking is the person's: no command, no data-command");
  } finally { app.destroy(); }
});

test("what the bar shows follows the selected keyring: name, and search/Lock/Add only while unlocked", () => {
  const open = wallet({ name: "Work" });
  const shut = wallet({ locked: true });
  try {
    const spec = open.titlebarSpec();
    assert.deepEqual(spec.title.text(), { name: "Work" }, "a name, shown as written");
    assert.deepEqual(shownIds(spec), ["wallet.search.set", "wallet.database.lock", "wallet.credential.compose.request"]);
    open.searchQuery = "mail";
    assert.equal(spec.center.value(), "mail", "the bar's search shows the query, whoever set it");
    assert.deepEqual(shownIds(shut.titlebarSpec()), ["wallet.database.unlock"], "a locked keyring offers only the passphrase");
    open.activeKeyring = null;
    assert.equal(spec.title.text(), "Wallet", "no keyring configured: the app's name");
    assert.deepEqual(shownIds(spec), []);
  } finally { open.destroy(); shut.destroy(); }
});

test("no bar icon can be taken for the app menu (≡)", () => {
  const app = wallet();
  try {
    const spec = app.titlebarSpec();
    for (const item of spec.trailing) assert.doesNotMatch(String(item.icon), /list|menu|three-dots|grip|justify/u, item.id);
  } finally { app.destroy(); }
});

test("the in-page header duplicates are gone: one search box, one lock control, one Add Credential", async () => {
  const source = await readFile(new URL("../src/client/components/OsWalletApp.js", import.meta.url), "utf8");
  for (const gone of ["osa-wallet-main-header", "osa-wallet-search-input", "btn-lock-state", "btn-add-secret", "lockStateMarkup"]) assert.ok(!source.includes(gone), `${gone} is not in the window`);
  const model = await readFile(new URL("../src/client/WalletModel.js", import.meta.url), "utf8");
  assert.ok(!model.includes("osa-wallet-search-input"), "the model no longer writes an in-page search box");
  assert.match(source, /class="os-btn os-btn-primary btn-unlock-db"/u, "the passphrase form stays in the page");
});

const chrome = await findChrome();
test("the Wallet's title bar fits at 1200 and 400 px, in both directions", { skip: !chrome && "no headless Chrome", timeout: 60_000 }, async () => {
  const app = wallet({ name: "Personal passwords and shared family logins" });
  try {
    const stills = process.env.TITLEBAR_STILLS || null;
    const ltr = await measureTitlebar(chrome, app.titlebarSpec(), { appName: "Wallet", stills, name: "wallet" });
    const rtl = await measureTitlebar(chrome, app.titlebarSpec(), { appName: "Wallet", widths: [400], dir: "rtl", stills, name: "wallet" });
    for (const [width, result] of [...Object.entries(ltr), ["400-rtl", rtl[400]]]) assert.deepEqual(layoutProblems(result, parseInt(width, 10)), [], `${width}: ${JSON.stringify(result)}`);
    assert.deepEqual(ltr[1200].steps, [], "nothing collapses at 1200 px");
    assert.ok(ltr[400].shown.includes("Add Credential"), `Add Credential stays on a phone: ${ltr[400].shown}`);
  } finally { app.destroy(); }
});
