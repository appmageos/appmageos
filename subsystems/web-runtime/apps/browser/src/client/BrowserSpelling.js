/**
 * The word under the pointer in a text field, and putting another in its place (B-SPELL). Both run
 * in the tab's private world. A right-click puts the cursor into the word; a field that does not
 * want spell check, or a password, answers nothing.
 */
const FIND = `
  const LETTER = /[\\p{L}\\p{M}\\p{N}'’]/u;
  const around = (text, at) => {
    let from = at, to = at;
    while (from > 0 && LETTER.test(text[from - 1])) from--;
    while (to < text.length && LETTER.test(text[to])) to++;
    while (from < to && /['’]/.test(text[from])) from++;
    while (to > from && /['’]/.test(text[to - 1])) to--;
    return { from, to, word: text.slice(from, to) };
  };
  let root = document;
  while (root.activeElement?.shadowRoot) root = root.activeElement.shadowRoot;
  const field = root.activeElement;
  if (!field || field.spellcheck === false || field.type === "password") return null;
  if (typeof field.value === "string") {
    let at; try { at = field.selectionStart; } catch { return null; }
    if (typeof at !== "number") return null;
    const found = around(field.value, at);
    return { ...found, select: () => field.setSelectionRange(found.from, found.to) };
  }
  const marked = getSelection(), node = marked?.anchorNode;
  if (!field.isContentEditable || node?.nodeType !== Node.TEXT_NODE) return null;
  const start = marked.getRangeAt(0);
  if (start.startContainer.nodeType !== Node.TEXT_NODE) return null;
  const text = start.startContainer, found = around(text.data, start.startOffset);
  return { ...found, select: () => marked.setBaseAndExtent(text, found.from, text, found.to) };`;

export const WORD_SCRIPT = `(() => { const found = (() => {${FIND}})(); return found?.word || ""; })()`;

/** Replaces the word only when it is still there; as typed text, so that the page notices it and Undo works. */
export const replaceScript = (word, guess) => `(() => {
  const found = (() => {${FIND}})();
  if (!found || found.word !== ${JSON.stringify(word)}) return false;
  found.select();
  return document.execCommand("insertText", false, ${JSON.stringify(guess)});
})()`;

export class BrowserSpelling {
  constructor(app) { this.app = app; }

  /** `{ word, guesses }` for a wrong word, else null. */
  async at(tabId) {
    const { app } = this;
    if (app._getBrowserSettings().spellCheck === false) return null;
    const ask = (action, payload) => app.bus.request(action, payload, 400).catch(() => null);
    const word = (await ask("evaluate_js", { tabId, script: WORD_SCRIPT }))?.result;
    if (!word || typeof word !== "string") return null;
    const guesses = (await ask("check_word", { word }))?.guesses;
    return Array.isArray(guesses) ? { word, guesses } : null;
  }

  replace(tabId, word, guess) { return this.app.bus.request("evaluate_js", { tabId, script: replaceScript(word, guess) }); }

  learn(word) { return this.app.bus.request("learn_word", { word }); }
}
