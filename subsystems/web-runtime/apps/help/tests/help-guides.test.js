// What names a guide, where a link in one leads, and what the online button says.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { HELP_HOME, headingAnchor, onlineDocsState, parseGuideTarget, resolveGuideLink } from "../src/client/helpGuide.js";
import { GuideList } from "../src/client/components/GuideList.js";
import { headingSlug } from "../../system-ui-server/src/server/ai/catalogue/AgentDocRefs.js";

test("a guide is named by its app, its file and a part of it; anything else names none", () => {
  assert.deepEqual(parseGuideTarget("org.appmage.Files"), { app: "org.appmage.Files" });
  assert.deepEqual(parseGuideTarget("org.appmage.Settings/panels/wifi#Join a network"), { app: "org.appmage.Settings", reference: "org.appmage.Settings/panels/wifi", section: "join-a-network" });
  for (const wrong of ["", null, "files", "org.appmage.Files/../secret", "/etc/passwd", "https://example.org/", "org.appmage.Files/a b"]) assert.equal(parseGuideTarget(wrong), null, String(wrong));
});

test("a part is named as the server names it", () => {
  for (const heading of ["Wi-Fi & VPN", "Go back and forward", "What's new?", " 3D "]) assert.equal(headingAnchor(heading), headingSlug(heading), heading);
});

test("a relative link opens the guide beside it, a web address the Browser, the rest nothing", () => {
  const from = "org.appmage.Settings/panels/index";
  assert.deepEqual(resolveGuideLink("wifi.md", from), { kind: "guide", reference: "org.appmage.Settings/panels/wifi" });
  assert.deepEqual(resolveGuideLink("../usage.md#pages", from), { kind: "guide", reference: "org.appmage.Settings/usage", section: "pages" });
  assert.deepEqual(resolveGuideLink("#here", from), { kind: "guide", reference: from, section: "here" });
  assert.deepEqual(resolveGuideLink("https://example.org/a", from), { kind: "web", url: "https://example.org/a" });
  for (const wrong of ["../../../secret.md", "/docs/user/index", "javascript:alert(1)", "file:///etc/passwd", "picture.png", ""]) assert.deepEqual(resolveGuideLink(wrong, from), { kind: "none" }, wrong);
});

test("the online button follows the connection, and an unknown one is not called offline", () => {
  assert.equal(onlineDocsState({ state: "unavailable" }).enabled, false);
  assert.match(onlineDocsState({ state: "unavailable" }).note, /offline/u);
  assert.match(onlineDocsState({ state: "blocked" }).note, /sign in/u);
  for (const state of ["available", "unknown"]) assert.equal(onlineDocsState({ state }).enabled, true);
  assert.equal(onlineDocsState(null).enabled, true);
});

test("no website address is written in the app", async () => {
  for (const file of ["components/OsHelpApp.js", "components/GuidePage.js", "components/GuideList.js", "helpGuide.js"]) assert.doesNotMatch(await readFile(new URL(`../src/client/${file}`, import.meta.url), "utf8"), /appmage\.online/u, file);
  assert.match(HELP_HOME, /^org\.appmage\.Help\//u);
});

test("a list that was filled before its window had a size brings the open guide in sight once it has one", () => {
  const before = globalThis.ResizeObserver;
  let sized = null, seen = 0;
  globalThis.ResizeObserver = class { constructor(run) { sized = run; } observe(node) { this.node = node; } };
  try {
    const element = { scrollTop: 0, addEventListener() {}, querySelectorAll: () => [], querySelector: (selector) => (/aria-current/u.test(selector) ? { scrollIntoView: () => { seen += 1; } } : null) };
    const list = new GuideList({ element, t: (text) => text });
    list.showApps([{ app: "org.appmage.Files", name: "Files", start: "org.appmage.Files/usage", builtIn: true, guides: [] }], "org.appmage.Files/usage");
    const filled = seen;
    sized?.();
    assert.equal(seen, filled + 1);
  } finally { globalThis.ResizeObserver = before; }
});
