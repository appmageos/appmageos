// Run with `os-cfg ui eval` (via `just i18n-live-scan`). Switches this surface
// to the en-XA pseudo-locale, where every string that went through
// translation is shown as ⟦ … ⟧, then lists visible text and labels that
// are not bracketed: those were never translated. Restores the surface after.
const tx = app?.tx || window.translationManager || window.desktopApp?.translationManager;
if (!tx?.setPseudoLocale) return { error: "this surface has no TranslationManager with pseudo-locale support" };
const SKIP = '[contenteditable="true"], [data-i18n-skip], .xterm, pre, code, textarea, script, style, noscript';
const meaningful = text => /[A-Za-z]{2,}/.test(text) && !/^[\w.-]+@[\w.-]+$|^https?:|^\/|^[\d\s.,:%+\-–×x/()]+$/.test(text);
const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; };
// Already active when the window opened with the persisted developer flag:
// scan as rendered. Otherwise switch this window now (re-render events fire).
const preset = Boolean(tx.pseudoLocale);
if (!preset) {
  tx.setPseudoLocale("en-XA");
  await new Promise(resolve => setTimeout(resolve, 1500));
}
const found = new Map();
const note = (text, where) => { text = text.trim().replace(/\s+/g, " "); if (meaningful(text) && !text.includes("⟦")) found.set(text, where); };
const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
for (let node; (node = walker.nextNode());) {
  const el = node.parentElement;
  if (!el || el.closest(SKIP) || !visible(el)) continue;
  note(node.nodeValue, `${el.tagName.toLowerCase()}${el.className && typeof el.className === "string" ? "." + el.className.trim().split(/\s+/)[0] : ""}`);
}
for (const el of document.querySelectorAll("[title], [placeholder], [aria-label]")) {
  if (el.closest(SKIP)) continue;
  for (const attr of ["title", "placeholder", "aria-label"]) if (el.hasAttribute(attr)) note(el.getAttribute(attr), `@${attr}`);
}
const missingKeys = tx.getMissingKeys?.() || [];
if (!preset) tx.setPseudoLocale(null);
return { surface: location.pathname, preset, untranslated: [...found].map(([text, where]) => ({ text, where })).slice(0, 300), count: found.size, missingKeys };
