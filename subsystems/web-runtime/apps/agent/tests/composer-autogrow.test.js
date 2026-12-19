// A multi-line message showed an ugly scrollbar in the Assistant's message box;
// the box must grow with its text and only scroll past its maximum height.
import test from "node:test";
import assert from "node:assert/strict";
import { AgentComposer } from "../src/client/components/AgentComposer.js";

// A border-box textarea: scrollHeight = content + padding (12px), capped by CSS max-block-size.
function box(contentPx, cap = 220, border = 0) {
  return { style: {}, get scrollHeight() { return contentPx + 12; }, _cap: cap, _border: border };
}

function grow(ta) {
  const old = globalThis.getComputedStyle;
  globalThis.getComputedStyle = (el) => ({ maxBlockSize: `${el._cap}px`, borderBlockStartWidth: `${el._border}px`, borderBlockEndWidth: `${el._border}px` });
  try { AgentComposer.prototype._autoGrow.call({ textarea: ta }); } finally { globalThis.getComputedStyle = old; }
}

test("the box is as tall as its text plus padding, with no scrollbar, below its maximum", () => {
  const ta = box(66); // three lines
  grow(ta);
  assert.equal(ta.style.height, "78px");
  assert.equal(ta.style.overflowY, "hidden");
});

test("past its CSS maximum the box stops growing and only then scrolls", () => {
  const ta = box(400, 160);
  grow(ta);
  assert.equal(ta.style.height, "160px");
  assert.equal(ta.style.overflowY, "auto");
});

test("the CSS keeps the box border-box with the scrollbar hidden by default", async () => {
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("../src/client/components/OsAgentApp.js", import.meta.url), "utf8");
  const rule = css.match(/\.aga-input \{[^}]*\}/)[0];
  assert.match(rule, /box-sizing: border-box/);
  assert.match(rule, /overflow: hidden/);
});

// Showcase takes, 2026-12-09: a message that wrapped to a second line was clipped. The
// redesigned card is a flex column, and the box's inherited flex: 1 (basis 0%) pinned it at its
// one-row height, so _autoGrow's inline height was ignored (live: style 71px, computed 44px).
test("in the column card the box sizes to its own height and stops at about six lines", async () => {
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("../src/client/components/OsAgentApp.js", import.meta.url), "utf8");
  assert.match(css, /\.aga-composer-container \{[^}]*flex-direction: column/, "the card is a column (the case this guards)");
  const rule = css.match(/\.aga-composer-container \.aga-input \{[^}]*\}/)?.[0];
  assert.ok(rule, "the card has its own rule for the box");
  const flex = rule.match(/(?:^|[\s;{])flex:\s*([^;]+);/)?.[1]?.trim();
  assert.ok(flex, "the rule sets flex itself instead of inheriting .aga-input's flex: 1");
  const [grow, , basis = "auto"] = flex.split(/\s+/);
  assert.equal(grow, "0", "it does not grow into a basis-0 slot");
  assert.ok(basis === "auto" || basis === "content", `basis follows the inline height (got ${basis})`);
  const max = rule.match(/max-block-size:\s*([^;]+);/)?.[1] || "";
  const lines = Number(max.match(/(\d+(?:\.\d+)?)lh/)?.[1]);
  assert.ok(lines >= 5 && lines <= 7, `the cap is about six lines in lh, so it follows the font size (got ${max})`);
});

// Live on default (2026-12-09): the theme's textarea rule wins over .aga-input's border: 0 and
// leaves a 1px border, so a border-box height of scrollHeight was 2px short of a wrapped line.
test("a bordered border-box box adds its block borders, so the last line is not cut", () => {
  const ta = box(54, 220, 1); // two lines + 1px borders
  grow(ta);
  assert.equal(ta.style.height, "68px");
  assert.equal(ta.style.overflowY, "hidden");
});
