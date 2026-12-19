import test from "node:test";
import assert from "node:assert/strict";
import { OsDesktopCanvas } from "../src/client/components/desktop/OsDesktopCanvas.js";
import { createCanvasFixture } from "./helpers/desktop-canvas-fixture.js";

// Live on a desktop at 20px text, the Clock & Weather body measured scrollHeight 214 vs
// clientHeight 198 and showed a 10px scrollbar (2026-12-10). The saved height was fixed and the
// body was overflow:auto. Widgets whose content has a natural size must grow to it, and no
// widget may show scrollbar chrome at any text size or scale.

const css = OsDesktopCanvas.styles;
const rule = selector => {
  const found = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)].filter(([, sel]) => sel.split(",").map(s => s.trim()).includes(selector));
  return found.map(([, , body]) => body).join(";");
};

function card(type, h = 200) {
  const owner = createCanvasFixture();
  const style = { props: {}, setProperty(name, value) { this.props[name] = value; } };
  const element = { className: "", dataset: {}, style, innerHTML: "", querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, classList: { add() {}, remove() {}, toggle() {} } };
  owner.el = (tag, className) => Object.assign(element, { className });
  owner.getDesktopWorkArea = () => ({ left: 0, top: 0, right: 1920, bottom: 1080 });
  for (const name of ["bindCommand", "bindItemMenu", "makeMovable", "makeResizable", "mountExtensionWidget"]) owner[name] = () => {};
  owner.t = value => value; owner.widgetTitle = value => value;
  return owner.createWidget({ id: `w-${type}`, type, x: 10, y: 10, w: 440, h });
}

test("content-sized widgets grow to their content: saved height is a minimum, never a scroll box", () => {
  for (const type of ["clock", "calendar", "world", "timer"]) {
    const element = card(type, 230);
    assert.match(element.className, /\bwidget-fit-content\b/u, type);
    assert.equal(element.style.props["--widget-h"], element.style.height, type);
  }
  const fit = rule(".desktop-widget.widget-fit-content");
  assert.match(fit, /height:auto!important/u);
  assert.match(fit, /min-height:var\(--widget-h/u);
  const body = rule(".desktop-widget.widget-fit-content>.widget-body");
  assert.match(body, /overflow:hidden!important/u);
  assert.match(body, /flex:1 0 auto/u);
});

test("list widgets keep their saved height and no widget body draws a scrollbar", () => {
  const notes = card("notes", 190);
  assert.doesNotMatch(notes.className, /widget-fit-content/u);
  assert.equal(notes.style.height, "190px");
  assert.match(rule(".desktop-widget .widget-body"), /scrollbar-width:none/u);
  assert.match(rule(".desktop-widget .widget-body::-webkit-scrollbar"), /display:none/u);
});
