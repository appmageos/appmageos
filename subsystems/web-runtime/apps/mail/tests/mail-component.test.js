import test from "node:test";
import assert from "node:assert/strict";
import { OsMailApp } from "../src/client/components/OsMailApp.js";
import { MailStateStore } from "../src/client/MailStateStore.js";
import { clickEveryTitlebarItem } from "../../system-ui-server/tests/helpers/titlebar-clicks.js";
import { findChrome, measureTitlebar, layoutProblems } from "../../system-ui-server/tests/helpers/titlebar-layout.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { extractComponentCapabilities } from "../../../../../scripts/lib/extract-component-capabilities.mjs";
import { fileURLToPath } from "node:url";

async function withMail(run) {
  const priorDocument = globalThis.document, priorWindow = globalThis.window;
  const priorStyle = Object.getOwnPropertyDescriptor(OsMailApp.prototype, "applyStyles");
  let component;
  globalThis.document = { removeEventListener() {} };
  globalThis.window = new EventTarget();
  Object.defineProperty(OsMailApp.prototype, "applyStyles", { configurable: true, value() {} });
  try {
    component = new OsMailApp({ appClient: null });
    component.store = new MailStateStore(null); component._mailLoaded = true;
    component.composerModal = { container: { style: { display: "none" }, querySelector: () => component.store.getState().composer.isOpen ? {} : null }, destroy() {} };
    component._mailSubscription = component.store.subscribe(value => {
      component.composerModal.container.style.display = value.composer.isOpen ? "block" : "none";
      for (const notify of component._mailObservers) notify();
    });
    const controller = Object.create(UiController.prototype);
    Object.assign(controller, { commands: new Map(), controls: new Map(), instanceId: "mail-controller", generation: 1, register() {}, runtimeContext() { return { controllerInstanceId: this.instanceId, generation: this.generation }; } });
    component.uiController = controller;
    component.initializeCapabilities(); component.markCapabilitiesReady();
    await run(component, component.applicationContract, controller);
  } finally {
    component?.destroy();
    if (priorStyle) Object.defineProperty(OsMailApp.prototype, "applyStyles", priorStyle); else delete OsMailApp.prototype.applyStyles;
    globalThis.document = priorDocument; globalThis.window = priorWindow;
  }
}

test("Mail helpers observe real store state, omit private content and refuse replacement drafts", () => withMail(async (component, contract) => {
  component.store.setState({ selectedMessage: { subject: "private subject", bodyText: "private body" }, selectedMessageId: "message-id" });
  const current = contract.read("mail.state", {}).value;
  assert.equal(current.selectedMessageId, "message-id");
  assert.ok(!JSON.stringify(current).includes("private"));
  const opened = await component.composeNewMail({});
  assert.equal(opened.verification.passed, true); assert.equal(opened.result.sent, false);
  const draft = component.store.getState().composer.draft;
  await assert.rejects(component.composeNewMail({}), { code: "CONTROL_NOT_ACTIONABLE" });
  assert.equal(component.store.getState().composer.draft, draft);
  component.store.closeComposer();
  await assert.rejects(component.composeNewMail({ unexpected: true }), { code: "INVALID_COMMAND_INPUT" });
  assert.equal(component.store.getState().composer.isOpen, false);
}));

// Mail's title bar is the folder title, search, Sync and New Message, each one a command.
test("every title bar item runs its own Mail command, with input the command accepts", () => withMail(async component => {
  const clicks = await clickEveryTitlebarItem(component, { query: "from:ana is:unread" });
  assert.deepEqual(clicks.map(c => [c.item, c.ran]), [
    ["mail.search.set", ["mail.search.set", { query: "from:ana is:unread" }]],
    ["mail.sync.now", ["mail.sync.now", {}]],
    ["mail.compose.open", ["mail.compose.open", {}]]
  ]);
  assert.ok(clicks.every(c => c.count === 1), "each click runs exactly one command");
  const spec = component.titlebarSpec();
  component.store.setState({ activeFolder: "starred", searchQuery: "x" });
  assert.equal(spec.title.text(), "Starred", "the title is the open folder");
  assert.equal(spec.center.value(), "x", "the bar shows the store's query");
}));

test("mail.search.set searches through the store and verifies the shown query", () => withMail(async component => {
  const asked = [];
  component.store.refreshMessages = async () => { asked.push(component.store.getState().searchQuery); };
  const done = await component.searchMail({ query: "subject:invoice" });
  assert.equal(done.verification.passed, true);
  assert.deepEqual(asked, ["subject:invoice"]);
}));

test("keyboard New Message uses the same registered helper", () => withMail(async component => {
  component._bindGlobalKeybindings();
  const key = new Event("keydown", { cancelable: true }); Object.defineProperty(key, "key", { value: "c" });
  window.dispatchEvent(key); await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(component.store.getState().composer.isOpen, true);
}));

test("Mail readiness/disposal and source-derived schemas use the shared foundation", () => withMail(async (component, contract) => {
  component._mailLoaded = false;
  await assert.rejects(component.composeNewMail({}), { code: "CONTROL_NOT_ACTIONABLE" });
  component._mailLoaded = true;
  const root = fileURLToPath(new URL("../../../../../", import.meta.url));
  const extracted = await extractComponentCapabilities(fileURLToPath(new URL("../src/client/components/OsMailApp.js", import.meta.url)), root, {
    packageRoot: fileURLToPath(new URL("../src/client/", import.meta.url))
  });
  assert.deepEqual(extracted.gaps, []); assert.deepEqual(extracted.commands.map(c => c.id).sort(), ["mail.attachment.save", "mail.compose.open", "mail.composer.attach", "mail.composer.attachment.remove", "mail.composer.close", "mail.composer.discard", "mail.composer.read", "mail.composer.recipients.set", "mail.composer.sender.set", "mail.composer.signature.set", "mail.composer.template.insert", "mail.composer.write", "mail.conversation.print", "mail.draft.open", "mail.folder.open", "mail.list.older", "mail.message.open", "mail.message.save", "mail.pictures.show", "mail.reply.open", "mail.rules.open", "mail.search.set", "mail.selection.set", "mail.send.undo", "mail.settings.open", "mail.sync.now", "mail.view.set"]); assert.equal(extracted.states.length, 1);
  const described = Object.fromEntries(contract.describe().commands.map(c => [c.id, c.inputSchema]));
  for (const c of extracted.commands) assert.deepEqual(c.inputSchema, described[c.id], c.id);
  const retained = component.composeNewMail; component.destroy();
  assert.throws(() => retained.call(component, {}), { code: "CONTRACT_CLOSED" });
}));

// Mail's real declaration laid out at 1200 and 400 px (and RTL at 400): nothing overlaps,
// the drag reserve holds, and at 400 px the search is an icon. TITLEBAR_STILLS=<dir> writes stills.
const chrome = await findChrome();
test("Mail's title bar fits at 1200 and 400 px, in both directions", { skip: !chrome && "no headless Chrome", timeout: 60_000 }, () => withMail(async component => {
  component.store.setState({ activeFolder: "all-inboxes" });
  const stills = process.env.TITLEBAR_STILLS || null;
  const ltr = await measureTitlebar(chrome, component.titlebarSpec(), { appName: "Mail", stills, name: "mail" });
  const rtl = await measureTitlebar(chrome, component.titlebarSpec(), { appName: "Mail", widths: [400], dir: "rtl", stills, name: "mail" });
  for (const [width, result] of [...Object.entries(ltr), ["400-rtl", rtl[400]]]) assert.deepEqual(layoutProblems(result, parseInt(width, 10)), [], `${width}: ${JSON.stringify(result)}`);
  assert.deepEqual(ltr[1200].steps, [], "nothing collapses at 1200 px");
  assert.ok(ltr[1200].search >= 300, "the full search shows at 1200 px");
  assert.ok(ltr[400].searchIcon > 0 && !ltr[400].search, `at 400 px the search is an icon (${ltr[400].steps})`);
  assert.ok(ltr[400].shown.includes("New Message"), "New Message stays in the bar on a phone");
}));
