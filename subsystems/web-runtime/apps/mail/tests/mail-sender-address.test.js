// The composer never chooses another sender (docs/usage.md M8).
import test from "node:test";
import assert from "node:assert/strict";
import { MailComposerModal } from "../src/client/components/MailComposerModal.js";

globalThis.translationManager ??= { t: (key, values = {}) => key.replace(/\{(\w+)\}/gu, (whole, name) => values?.[name] ?? whole) };
const accounts = [{ accountId: "acc_1", accountLabel: "Me", email: "me@example.com" }];
/** The composer's window drawn for a draft, with the elements its own code looks up. */
function drawn(draft, state = {}) {
  const calls = [], elements = {}, composer = Object.create(MailComposerModal.prototype);
  const element = (sel) => elements[sel] ||= { value: "", style: {}, innerHTML: "", dataset: {}, listeners: {}, classList: { add() {}, remove() {}, toggle() {} },
    addEventListener(type, fn) { this.listeners[type] = fn; }, focus() { this.focused = true; }, querySelector: () => null, querySelectorAll: () => [], setAttribute() {}, appendChild() {} };
  const container = { ...element("root"), querySelector: element, querySelectorAll: () => [], addEventListener() {} };
  const full = { accounts, gone: [{ accountId: "acc_old", email: "old@example.com" }], ...state, composer: { isOpen: true, mode: "dock", draft } };
  Object.assign(composer, { container, autoSaveTimer: null, async _mountTipTapEditor() {}, store: { getState: () => full, setState() {}, closeComposer() {}, refreshInboxes: async () => {}, refreshMessages: async () => {}, refreshOutbox: async () => {},
    rpc: async (method, args) => { calls.push([method, args]); return { success: true }; } } });
  return { composer, element, calls };
}
const draft = { accountId: "acc_old", to: [{ address: "bob@example.com" }], subject: "S" };

test("M8: From names the missing account and offers the others without choosing one", () => {
  const { composer } = drawn(draft);
  const options = composer._accountOptions("acc_old");
  assert.match(options, /<option value="" selected disabled>old@example\.com is no longer connected/u);
  assert.equal(options.match(/ selected/gu).length, 1);
  assert.doesNotMatch(composer._accountOptions("acc_1"), /no longer connected/u);
});

test("M8: Send does nothing until the person has chosen an account", async () => {
  const { composer, element, calls } = drawn(draft);
  composer._bindEvents(draft, "dock");
  clearTimeout(composer.autoSaveTimer);
  const press = element("#btn-send-mail").listeners.click;
  await press();
  assert.deepEqual(calls, []);
  assert.equal(element("#composer-account-select").focused, true);
  element("#composer-account-select").value = "acc_1";
  await press();
  assert.deepEqual(calls.filter(([m]) => m === "MailRpc.sendMail").map(([, a]) => a.accountId), ["acc_1"]);
});
