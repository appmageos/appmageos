import test from "node:test";
import assert from "node:assert/strict";
import { OsBrowserApp } from "../src/client/components/OsBrowserApp.js";

// 2026-12-08: a site's permission decision was kept under the page's full URL (what the shell
// sent), so it held for that one path and the site asked again everywhere else.
test("a decision made on one page of a site holds for the whole site", () => {
  const storage = new Map([["appmage.browser.permissions", JSON.stringify({
    "https://os.appmage.online/admin/dashboard": { notifications: true, geolocation: true },
    "https://os.appmage.online/user": { microphone: true },
    "https://example.org": { camera: false },
  })]]);
  const before = globalThis.localStorage;
  globalThis.localStorage = { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)) };
  try {
    const app = Object.create(OsBrowserApp.prototype);
    app.permissionDefaults = app.profileStorage = globalThis.localStorage;
    assert.equal(app._getOriginPermission("https://os.appmage.online", "geolocation"), true);
    assert.equal(app._getOriginPermission("https://os.appmage.online", "microphone"), true);
    assert.equal(app._getOriginPermission("https://example.org", "camera"), false);
    assert.deepEqual(Object.keys(JSON.parse(storage.get("appmage.browser.permissions"))).sort(), ["https://example.org", "https://os.appmage.online"], "folded and saved");
  } finally {
    globalThis.localStorage = before;
  }
});

test("the shell sends the site's origin for permission requests and queries", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../../../shell/src/browser.rs", import.meta.url), "utf8");
  const request = source.slice(source.indexOf("content_wv.connect_permission_request(")).split("\"tab:permission-request\"")[0];
  const query = source.slice(source.indexOf("content_wv.connect_query_permission_state("), source.indexOf("\"tab:permission-query\""));
  for (const handler of [request, query]) {
    assert.match(handler, /let origin = page_permission_origin\(/);
  }
});

// 2026-12-18: Gmail asked for notifications again although it was allowed, because the engine never
// learned the saved answer.
test("saved notification answers are sent to the engine, and again after a change (B-PERM-6)", () => {
  const storage = new Map([["appmage.browser.permissions", JSON.stringify({
    "https://mail.example": { notifications: true, camera: true }, "https://news.example": { notifications: false }, "https://maps.example": { geolocation: true },
  })]]);
  const sent = [];
  const app = Object.create(OsBrowserApp.prototype);
  app.permissionDefaults = app.profileStorage = { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)) };
  app.bus = { setNotificationAnswers: (...answers) => sent.push(answers) };
  app._updatePermissionBadge = () => {};
  app._sendNotificationAnswers();
  app._setOriginPermission("https://chat.example", "notifications", true);
  app._clearOriginPermission("https://news.example", "notifications");
  assert.deepEqual(sent, [
    [["https://mail.example"], ["https://news.example"]],
    [["https://mail.example", "https://chat.example"], ["https://news.example"]],
    [["https://mail.example", "https://chat.example"], []],
  ]);
  app.isIncognito = true;
  app._sendNotificationAnswers();
  app._setOriginPermission("https://private.example", "notifications", true);
  assert.equal(sent.length, 3, "a private window sends nothing");
});

test("showing the screen to a site is allowed one time; it is asked again the next time", async () => {
  const app = Object.create(OsBrowserApp.prototype);
  const answers = [], saved = [];
  let kept = null, panels = 0, action = "allow";
  app.omniboxComponent = { securityBadge: null };
  app.bus = { respondPermission: (id, allow) => answers.push([id, allow]) };
  app._getOriginPermission = () => kept;
  app._setOriginPermission = (_origin, kind, allow) => { saved.push([kind, allow]); };
  app._openBrowserPanel = async () => { panels += 1; return { closed: Promise.resolve({ reason: "action", action }) }; };
  const ask = async (requestId, kind) => { await app._openPermissionPanel({ requestId, kind, origin: "https://meet.example" }); await new Promise((r) => setImmediate(r)); };
  await ask("1", "screen-share");
  assert.deepEqual([answers.at(-1), saved, panels], [["1", true], [], 1], "allowed now, not kept");
  kept = true;
  await ask("2", "screen-share");
  assert.equal(panels, 2, "an answer kept earlier is not used");
  await ask("3", "camera");
  assert.equal(panels, 2, "other answers are kept as before");
  kept = null; action = "deny";
  await ask("4", "screen-share");
  assert.deepEqual(saved, [["screen-share", false]], "a no is remembered");
});

test("a page from a file is asked about by its name each time, and no answer is kept (B-SEC-5)", async () => {
  const saved = [], sent = [], shown = [];
  const app = Object.create(OsBrowserApp.prototype);
  app.omniboxComponent = {};
  app._getOriginPermission = () => null;
  app._setOriginPermission = (...entry) => saved.push(entry);
  app.bus = { respondPermission: (...answer) => sent.push(answer) };
  let action = "allow";
  app._openBrowserPanel = async (_kind, { props }) => { shown.push(props); return { closed: Promise.resolve({ reason: "action", action }) }; };
  const ask = async (id) => { await app._openPermissionPanel({ requestId: id, kind: "web-content", origin: "file:///home/u/My%20page.html", hosts: ["cdn.example"] }); await new Promise((r) => setTimeout(r)); };
  await ask("1");
  action = "deny";
  await ask("2");
  assert.deepEqual(saved, []);
  assert.deepEqual(sent, [["1", true], ["2", false]]);
  assert.deepEqual(shown[0].hosts, ["cdn.example"]);

  const { PermissionPanel } = await import("../src/client/components/panels/PermissionPanel.js");
  const texts = [];
  const el = (_tag, _cls, text) => { if (text) texts.push(text); return { style: {}, append() {} }; };
  new PermissionPanel({ t: (text) => text, el, button: () => el(), container: { append() {} } }).render(shown[0]);
  assert.deepEqual(texts, ["My page.html", "wants to load content from the web", "cdn.example"]);
});

test("a page from a file says once which web hosts it wants (B-SEC-5)", async () => {
  const { readFile } = await import("node:fs/promises");
  const rust = await readFile(new URL("../../../shell/src/local_pages.rs", import.meta.url), "utf8");
  const script = rust.split('REMOTE_CONTENT_SCRIPT: &str = r##"')[1].split('"##;')[0];
  const run = (protocol, elements) => {
    const told = [];
    const make = ({ tag, text = "", ...attributes }) => ({ textContent: text, rel: attributes.rel || "", getAttribute: (name) => attributes[name] ?? null,
      matches: (selector) => selector.split(",").some((part) => { const [, name, needs] = part.trim().match(/^(\w+)(?:\[(\w+)\])?$/u); return name === tag && (!needs || attributes[needs] !== undefined); }) });
    const all = elements.map(make);
    const document = { querySelectorAll: (selector) => all.filter((el, i) => selector.startsWith("style") ? ["style", "script"].includes(elements[i].tag) && !elements[i].src : selector === "[style]" ? elements[i].style : elements[i].src || elements[i].srcset || elements[i].href) };
    const window = { webkit: { messageHandlers: { web_content: { postMessage: (text) => told.push(JSON.parse(text)) } } } };
    new Function("location", "document", "window", "addEventListener", script)({ protocol }, document, window, (kind, run) => { if (kind === "load") run(); });
    return told;
  };
  assert.deepEqual(run("file:", [{ tag: "img", src: "https://cdn.example/a.png" }, { tag: "script", text: 'fetch("https://api.example:8443/x"); const ns = "http://www.w3.org/2000/svg"' }]), [["cdn.example", "api.example:8443"]]);
  assert.deepEqual(run("file:", [{ tag: "img", src: "a.png" }, { tag: "link", rel: "canonical", href: "https://example.org/" }, { tag: "style", text: "p{color:red}" }]), [], "nothing from the web, no question");
  assert.deepEqual(run("file:", [{ tag: "script", src: "app.js" }]), [[]], "a script file may load anything");
  assert.deepEqual(run("https:", [{ tag: "img", src: "https://cdn.example/a.png" }]), []);
});
