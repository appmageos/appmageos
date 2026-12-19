// Screen-reader audit of one live surface, in the real WebKit (what Orca reads through
// AT-SPI comes from the same accessible names and roles).
//   just write --instance default /tmp/a11y-check.js tests/ui/eval/a11y-check.js
//   os-cfg ui eval /tmp/a11y-check.js --surface app:settings --uid <uid>
// Reports controls a screen reader cannot name, images without alt text, form fields without a
// label, focus order broken by positive tabindex, duplicate ids that break aria references,
// and focusable things hidden from the screen reader. Read-only: nothing is clicked or changed.
const shown = (el) => {
  const s = getComputedStyle(el);
  const b = el.getBoundingClientRect();
  return s.display !== "none" && s.visibility !== "hidden" && b.width > 0 && b.height > 0;
};
const id = (el) => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${[...el.classList].slice(0, 3).map((c) => `.${c}`).join("")}`;
const text = (value) => String(value || "").replace(/\s+/gu, " ").trim();

/** The accessible name the way the browser computes it, close enough for an audit. */
function accessibleName(el) {
  const labelledby = el.getAttribute("aria-labelledby");
  if (labelledby) {
    const named = labelledby.split(/\s+/u).map((ref) => document.getElementById(ref)?.textContent || "").join(" ");
    if (text(named)) return text(named);
  }
  if (text(el.getAttribute("aria-label"))) return text(el.getAttribute("aria-label"));
  if (el.labels?.length) {
    const named = [...el.labels].map((label) => label.textContent).join(" ");
    if (text(named)) return text(named);
  }
  if (el.tagName === "IMG" || (el.tagName === "INPUT" && el.type === "image")) return text(el.getAttribute("alt"));
  if (el.tagName === "INPUT" && /^(submit|button|reset)$/u.test(el.type)) return text(el.value);
  const inner = [...el.querySelectorAll("img[alt], svg title, [aria-label]")].map((n) => n.getAttribute("alt") || n.getAttribute("aria-label") || n.textContent).join(" ");
  const own = el.tagName === "SELECT" || el.tagName === "TEXTAREA" || el.tagName === "INPUT" ? "" : el.textContent;
  return text(own) || text(inner) || text(el.getAttribute("title")) || text(el.getAttribute("placeholder"));
}

const CONTROLS = "button, a[href], input:not([type=hidden]), select, textarea, [role=button], [role=link], [role=tab], [role=menuitem], [role=switch], [role=checkbox], [role=option], [tabindex]:not([tabindex='-1'])";
const problems = { unnamed: [], imagesNoAlt: [], fieldsNoLabel: [], positiveTabindex: [], duplicateIds: [], hiddenButFocusable: [] };
let controls = 0;
for (const el of document.querySelectorAll(CONTROLS)) {
  if (!shown(el) || el.closest("[aria-hidden='true']") && el.tabIndex < 0) continue;
  controls += 1;
  const name = accessibleName(el);
  if (!name) problems.unnamed.push(id(el));
  if (/^(INPUT|SELECT|TEXTAREA)$/u.test(el.tagName) && !/^(submit|button|reset|image)$/u.test(el.type || "") && !(el.labels?.length || el.getAttribute("aria-label") || el.getAttribute("aria-labelledby"))) {
    problems.fieldsNoLabel.push(`${id(el)}${el.placeholder ? ` (placeholder only: "${text(el.placeholder).slice(0, 40)}")` : ""}`);
  }
  if (el.tabIndex > 0) problems.positiveTabindex.push(`${id(el)} tabindex=${el.tabIndex}`);
  if (el.closest("[aria-hidden='true']") && el.tabIndex >= 0) problems.hiddenButFocusable.push(id(el));
}
for (const img of document.querySelectorAll("img")) {
  if (shown(img) && !img.hasAttribute("alt") && img.getAttribute("role") !== "presentation") problems.imagesNoAlt.push(id(img));
}
const seen = new Map();
for (const el of document.querySelectorAll("[id]")) seen.set(el.id, (seen.get(el.id) || 0) + 1);
for (const [key, count] of seen) if (count > 1) problems.duplicateIds.push(`#${key} ×${count}`);

const landmarks = document.querySelectorAll("main, [role=main], nav, [role=navigation], header, [role=banner], aside, [role=complementary]").length;
const headings = document.querySelectorAll("h1, h2, h3, [role=heading]").length;
const count = Object.values(problems).reduce((n, list) => n + list.length, 0);
for (const key of Object.keys(problems)) problems[key] = problems[key].slice(0, 25);
return {
  ok: count === 0,
  surface: location.pathname,
  lang: document.documentElement.lang || null,
  title: document.title || null,
  controls,
  landmarks,
  headings,
  problemCount: count,
  problems,
};
