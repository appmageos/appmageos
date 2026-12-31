// Text direction in a right-to-left interface: the layout follows the language, each text its own content.
// "- milk", "/home/user", "+1 202 555 0123" and "5 files" are left-to-right texts; inside a right-to-left line their first
// or last sign would move to the other side ("milk -"). Three things put that right, everywhere at once:
//  - text fields, editors and code: rules in framework-base.css;
//  - a value put into a translated sentence: isolated() (TranslationManager, serverText);
//  - a text that stands alone, such as a file name in a list: installTextDirection marks it when it needs it.
// A text of several paragraphs that a person wrote (a message, a note) has the class os-own-text.
// Guideline: built-in-app-development-guidelines.md, "Text direction".

const RTL = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;
const LETTER = /\p{L}/u;
// A phone number, a signed or a bracketed number. "10 - 5" is a range and is read in the language's direction.
const NUMBER = /^(?=.*\d)(?!.*\s[-–]\s)[+\-−(*#\d][\d\s().\-*#/%,]*$/u;
const LRI = "\u2066", PDI = "\u2069";
const FLAG = "__appmageTextDirection", MARK = "data-text-ltr";
const SKIP = "[contenteditable]:not([contenteditable='false']), .xterm, .cm-editor, svg, pre, code, kbd, script, style, textarea, select, .os-own-text";

/** "ltr" or "rtl" by the first letter; for a text without letters "ltr" when it has digits, else null. */
export function directionOf(text) {
  const letter = LETTER.exec(String(text ?? ""))?.[0];
  if (letter) return RTL.test(letter) ? "rtl" : "ltr";
  return /\d/u.test(text) ? "ltr" : null;
}

/** True for a left-to-right text that a right-to-left line would put in the wrong order. */
export function needsLeftToRight(text) {
  const value = String(text ?? "").trim();
  if (!value || RTL.test(value)) return false;
  if (!LETTER.test(value)) return /[^\d]/u.test(value) && NUMBER.test(value);
  // From a letter to a letter or digit the order is right by itself.
  return !/^\p{L}(?:.*[\p{L}\p{M}\d])?$/su.test(value);
}

/** Whether a language is written from right to left ("ar", "ar_EG.UTF-8"). */
export const isRightToLeftLanguage = (language) => /^(?:ar|dv|fa|he|ps|ur|yi)(?![a-z])/iu.test(String(language || ""));

/** A value for a sentence of the language `rtl`: kept in its own order. Other values come back as they are. */
export function isolated(value, rtl) {
  return rtl && typeof value === "string" && !value.includes(LRI) && !value.includes("<") && needsLeftToRight(value) ? `${LRI}${value}${PDI}` : value;
}

/** Marks single texts below `root` that need it, and takes back marks that are no longer right. */
export function markTexts(root, win = globalThis.window) {
  const { document: doc } = win, own = root.nodeType === 3 ? root.parentElement : root;
  if (!own?.isConnected) return;
  const found = new Map();
  const look = (el) => {
    if (!el || found.has(el)) return;
    const wants = !el.firstElementChild && needsLeftToRight(el.textContent) && !el.closest(SKIP);
    if (wants || el.hasAttribute(MARK)) found.set(el, wants);
  };
  if (root.nodeType === 3) look(own);
  else {
    look(own); // its own text may have become part of several
    const texts = doc.createTreeWalker(own, win.NodeFilter.SHOW_TEXT);
    while (texts.nextNode()) if (texts.currentNode.data.trim()) look(texts.currentNode.parentElement);
  }
  // Read everything first, then write: one layout, not one for each text.
  const marks = [];
  for (const [el, wants] of found) {
    const was = el.getAttribute(MARK);
    if (!wants) { marks.push([el, null]); continue; }
    if (was !== null) continue;
    const { direction, textAlign } = win.getComputedStyle(el);
    if (direction === "rtl") marks.push([el, textAlign === "start" ? "start" : ""]);
  }
  for (const [el, mark] of marks) if (mark === null) el.removeAttribute(MARK); else el.setAttribute(MARK, mark);
}

/** Once for a page. In a left-to-right language it waits for the language to change and does nothing else. */
export function installTextDirection(win = globalThis.window) {
  const doc = win?.document, html = doc?.documentElement;
  if (!html || !win.MutationObserver) return null;
  if (win[FLAG]) return win[FLAG];
  const pending = new Set();
  let scheduled = false;
  const run = () => {
    scheduled = false;
    const roots = [...pending];
    pending.clear();
    for (const root of roots) {
      let above = root.parentNode;
      while (above && !roots.includes(above)) above = above.parentNode;
      if (!above) markTexts(root, win);
    }
  };
  const later = (node) => {
    pending.add(node);
    if (!scheduled) { scheduled = true; (win.requestAnimationFrame || win.setTimeout)(run); }
  };
  const texts = new win.MutationObserver((records) => {
    for (const { type, target, addedNodes } of records) {
      if (type === "characterData") later(target);
      else for (const node of addedNodes) if (node.nodeType === 1 || node.nodeType === 3) later(node);
    }
  });
  const follow = () => {
    texts.disconnect();
    if (html.getAttribute("dir") !== "rtl") return;
    texts.observe(html, { childList: true, characterData: true, subtree: true });
    if (doc.body) later(doc.body);
  };
  const language = new win.MutationObserver(follow);
  language.observe(html, { attributes: true, attributeFilter: ["dir"] });
  follow();
  return (win[FLAG] = { run });
}
