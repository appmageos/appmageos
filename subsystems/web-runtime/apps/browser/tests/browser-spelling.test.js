// Spell check in text fields (B-SPELL).
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { withBrowser } from "./helpers/browser-component-fixture.js";
import { WORD_SCRIPT, replaceScript } from "../src/client/BrowserSpelling.js";
import { BrowserPageMenu } from "../src/client/BrowserPageMenu.js";

/** A page with the cursor at `|`: in an input, or in an editable text when `rich`. */
function page(text, { rich = false, ...field } = {}) {
  const at = text.indexOf("|"), state = { value: text.replace("|", ""), marked: null };
  const node = { nodeType: 3, data: state.value };
  const element = rich ? { isContentEditable: true, spellcheck: true, ...field }
    : { type: "text", spellcheck: true, value: state.value, selectionStart: at, setSelectionRange: (from, to) => { state.marked = [from, to]; }, ...field };
  const context = {
    Node: { TEXT_NODE: 3 },
    document: { activeElement: element, execCommand: (_name, _ui, word) => { state.value = state.value.slice(0, state.marked[0]) + word + state.value.slice(state.marked[1]); return true; } },
    getSelection: () => ({ anchorNode: node, getRangeAt: () => ({ startContainer: node, startOffset: at }), setBaseAndExtent: (_a, from, _b, to) => { state.marked = [from, to]; } })
  };
  return { state, run: script => vm.runInNewContext(script, context) };
}

test("the word under the cursor is found, with accents and an apostrophe inside", () => {
  for (const rich of [false, true]) {
    assert.equal(page("I beleve| you", { rich }).run(WORD_SCRIPT), "beleve");
    assert.equal(page("say 'do|n't'", { rich }).run(WORD_SCRIPT), "don't");
    assert.equal(page("el camió|nn azul", { rich }).run(WORD_SCRIPT), "camiónn");
    assert.equal(page("a  |  b", { rich }).run(WORD_SCRIPT), "");
  }
});

test("a password, or a field without spell check, is never read", () => {
  assert.equal(page("secr|t", { type: "password" }).run(WORD_SCRIPT), "");
  assert.equal(page("cod|e", { spellcheck: false }).run(WORD_SCRIPT), "");
});

test("the suggestion takes the word's place, and only that word's", () => {
  for (const rich of [false, true]) {
    const there = page("I beleve| you", { rich });
    assert.equal(there.run(replaceScript("beleve", "believe")), true);
    assert.equal(there.state.value, "I believe you");
    const changed = page("I went| home", { rich });
    assert.equal(changed.run(replaceScript("beleve", "believe")), false);
    assert.equal(changed.state.value, "I went home");
  }
});

/** The labels of the menu over a wrong word, and what was asked of the engine. */
async function menu({ guesses = ["believe", "belie"], press = "", incognito = false, off = false, editable = true } = {}) {
  let labels;
  const asked = [];
  await withBrowser(async ({ component }) => {
    component.tabs = [{ id: "one", url: "https://one.test/" }]; component.activeTabId = "one"; component.isIncognito = incognito;
    component._getBaseHeight = () => 80; component._zoomForTab = () => 1;
    component.t = (key, vars = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => vars[name]);
    if (off) component.settingsStore.set({ spellCheck: false });
    component.bus.request = async (action, payload) => { asked.push([action, payload.word ?? payload.script]); return action === "evaluate_js" ? { ok: true, result: "beleve" } : { ok: true, guesses }; };
    component.transients = { destroy() {}, open: async ({ props }) => { labels = props.items.map(item => item.label); return { closed: Promise.resolve({ reason: "action", action: props.items.find(item => press && item.label?.startsWith(press))?.id }) }; } };
    await new BrowserPageMenu(component).open({ tabId: "one", editable });
  });
  return { labels, asked };
}

test("suggestions stand first in the menu; one is put in, a word of your own is kept", async () => {
  const pick = await menu({ press: "believe" });
  assert.deepEqual(pick.labels.slice(0, 3), ["believe", "belie", "Add “beleve” to the dictionary"]);
  assert.deepEqual(pick.asked.at(-1), ["evaluate_js", replaceScript("beleve", "believe")]);
  assert.deepEqual((await menu({ press: "Add " })).asked.at(-1), ["learn_word", "beleve"]);
  assert.equal((await menu({ guesses: [] })).labels[0], "No suggestions");
});

test("a right word, a private window, a switched-off check and plain text", async () => {
  assert.equal((await menu({ guesses: null })).labels[0], "Undo");
  assert.equal((await menu({ incognito: true })).labels.some(label => label?.startsWith("Add ")), false);
  assert.deepEqual((await menu({ off: true })).asked, []);
  assert.deepEqual((await menu({ editable: false })).asked, []);
});

test("the switch in Browser Settings reaches the engine, and starts on", () => withBrowser(async ({ component, posted }) => {
  component.omniboxComponent = null;
  const last = () => posted.filter(message => message.action === "set_spelling").at(-1)?.enabled;
  component._applyBrowserSettings(component._getBrowserSettings()); assert.equal(last(), true);
  component._setBrowserSettings({ spellCheck: false }); assert.equal(last(), false);
}));

test("the Assistant's command is the same switch, and says how it is set", () => withBrowser(async ({ component, contract, posted }) => {
  component.omniboxComponent = null;
  const last = () => posted.filter(message => message.action === "set_spelling").at(-1)?.enabled;
  assert.equal(contract.read("browser.state").value.spellCheck, true);
  for (const enabled of [false, false, true]) {
    const done = await component.setBrowserSpellCheck({ enabled });
    assert.deepEqual([done.result.enabled, done.verification.passed, last(), contract.read("browser.state").value.spellCheck], [enabled, true, enabled, enabled]);
  }
  await assert.rejects(() => component.setBrowserSpellCheck({}), { code: "INVALID_COMMAND_INPUT" });
}));
