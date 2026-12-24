// The sign-in page fits short screens (TASK-925, sign-in-screen-scale.md "The page's height"): the bars never
// leave the screen, the middle scrolls when it must, and below 720 logical pixels a tighter layout makes
// 1920 x 1080 at 200 % (960 x 540) show everything at once. The real measurement is
// tests/browser/sign-in-height/run.sh (WebKit); this checks the rules it depends on, without a browser.
import test from "node:test";
import assert from "node:assert/strict";
import { shellParts, buildPage } from "./browser/sign-in-height/page.mjs";

const { markup, styles } = await shellParts();
const block = (selector, css = styles) => {
  const at = css.indexOf(`${selector} {`);
  assert.ok(at >= 0, `${selector} rule exists`);
  return css.slice(at, css.indexOf("}", at));
};
const compactAt = styles.indexOf("@media (max-height: 719.98px) {");
const compact = compactAt < 0 ? "" : styles.slice(compactAt, styles.indexOf("/* Responsive Adjustments */", compactAt));

test("the measuring page is built from OsLoginShell's own markup and styles", async () => {
  for (const id of ["login-password-input", "login-forgot-btn", "network-btn", "power-btn"]) assert.match(markup, new RegExp(`id="${id}"`));
  const html = await buildPage({ lang: "ta" });
  assert.match(html, /உங்கள் கடவுச்சொல் ஏற்கப்பட்டது/, "the longest error line, translated");
  assert.equal(html.includes("${"), false, "every template expression was filled in");
});

test("the screen never scrolls: bars keep their rows and only the middle scrolls", () => {
  const shell = block("  .os-login-shell");
  assert.match(shell, /\n\s*height: 100vh;/);
  assert.equal(/min-height: 100vh/.test(shell), false, "a min-height lets the card push the bottom bar off the screen");
  assert.match(shell, /grid-template-rows: 80px minmax\(0, 1fr\) 80px;/);
  const middle = block("  .os-login-center-container");
  assert.match(middle, /overflow-y: auto;/);
  assert.match(middle, /min-height: 0;/);
  assert.match(styles, /\.os-login-center-container > \.os-login-card \{\s*margin: auto;/, "auto margins keep the card's top reachable");
});

test("short screens get the tighter layout, with touch-sized controls", () => {
  assert.ok(compact, "a max-height: 719.98px block exists");
  assert.match(compact, /grid-template-rows: 60px minmax\(0, 1fr\) 60px;/);
  for (const rule of [".os-login-card", ".os-user-avatar", ".os-login-inputs"]) assert.ok(compact.includes(`${rule} {`), rule);
  const heights = [...block("    .os-input, .os-primary-btn", compact).matchAll(/height: (\d+)px/g)].map((m) => Number(m[1]));
  assert.deepEqual(heights, [44], "the password field and Sign In stay 44 px high");
});

test("the recovery-key link is styled by the stylesheet, so the short layout can tighten it", () => {
  assert.match(markup, /<button class="os-login-forgot hidden" id="login-forgot-btn" type="button" tabindex="8" data-human-only>/);
  assert.ok(compact.includes(".os-login-forgot {"));
  assert.match(block("  .os-login-forgot"), /font-size: var\(--os-text-sm, 14px\);/);
});
