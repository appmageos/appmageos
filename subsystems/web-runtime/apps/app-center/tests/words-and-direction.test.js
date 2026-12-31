// App Center in every language: a refused action is said in the person's words, ids have names, and the featured apps move the
// right way when the page runs from right to left.
import test from "node:test";
import assert from "node:assert/strict";
import { appCenterComponent } from "./helpers/app-center-component-fixture.js";

function build(t) {
  const app = appCenterComponent();
  t.after(() => app.destroy());
  app.t = (text, values) => `«${Object.entries(values || {}).reduce((out, [name, value]) => out.replace(`{${name}}`, value), text)}»`;
  app.appClient = { tx: { hasKey: key => ["Flatpak", "Linux containers"].includes(key) } };
  app.state = { providers: [{ id: "oci", name: "Linux containers" }], appTypes: [{ id: "flatpak", name: "Flatpak" }] };
  return app;
}

test("a refused or failed command never shows its own message", t => {
  const app = build(t);
  for (const code of ["ELEVATION_REQUIRED", "TARGET_NOT_FOUND", "CONTROL_NOT_ACTIONABLE", "COMMAND_TIMEOUT", "VERIFICATION_FAILED", undefined]) {
    const words = app.commandProblemText(Object.assign(new Error("flatpak: error: exit 1"), { code }));
    assert.match(words, /^«[^»]+»$/, String(code));
    assert.doesNotMatch(words, /flatpak: error/);
  }
});

test("formats, sources and container states have names", t => {
  const app = build(t);
  assert.deepEqual(["flatpak", "oci", "odd"].map(id => app.formatName(id)), ["«Flatpak»", "«Linux containers»", "odd"]);
  assert.deepEqual(["running", "exited", undefined].map(state => app.containerState(state)), ["«Running»", "«Stopped»", "«Unknown»"]);
  assert.match(app.containerAccessSection({ contentType: "container", running: true, endpoints: { 6379: "127.0.0.1:6379" } }), /«\(container port 6379\)»/);
});

for (const [direction, moved] of [["ltr", "translateX(-100%)"], ["rtl", "translateX(100%)"]]) {
  test(`featured apps, ${direction}: the next one comes into view`, t => {
    const app = build(t), saved = globalThis.getComputedStyle;
    globalThis.getComputedStyle = () => ({ direction });
    t.after(() => { globalThis.getComputedStyle = saved; });
    const track = { style: {}, querySelectorAll: () => [{}, {}, {}] }, next = {};
    app.wireFeaturedCarousel({ querySelector: selector => (selector === ".ac-featured-track" ? track : selector === ".ac-carousel-next" ? { addEventListener: (_type, run) => { next.press = run; } } : null) });
    next.press();
    assert.equal(track.style.transform, moved);
  });
}

test("the repositories dialog says that App Center lists no apps from a repository you add", t => {
  const app = build(t);
  let shown = "";
  app.state.repositories = [];
  app.el = () => ({ set innerHTML(html) { shown = html; }, addEventListener() {}, remove() {}, querySelector: () => ({ addEventListener() {}, focus() {} }), querySelectorAll: () => [] });
  app.workspaceHost = { querySelector: () => null, appendChild() {} };
  app.showRepositories();
  assert.match(shown, /«App Center doesn&#0?39;t list the apps of a repository you add|«App Center doesn't list the apps of a repository you add/);
  assert.match(shown, /flatpak install --user/);
});
