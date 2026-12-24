// Settings › Background › Dynamic: "Follow theme" (themes spec §4.1). It is the
// first provider, selected for anyone who never chose; its interval is the theme's unless the person
// picks one, shown as "From theme: 30 min" with a reset; it says what it shows and, offline, that the
// theme's own pictures show. The login screen has no person's style, so it has no Follow theme.
import test from "node:test";
import assert from "node:assert/strict";
import { fakeContainer, countingShell } from "./helpers/panel-harness.js";
import { ownGlobals } from "./helpers/own-globals.js";
import { BackgroundSelector } from "../src/client/components/panels/helpers/BackgroundSelector.js";
import BackgroundPanel from "../src/client/components/panels/BackgroundPanel.js";

ownGlobals({
  document: { createElement: () => ({}), getElementById: () => null, head: { appendChild() {} }, querySelector: () => null },
  window: { addEventListener() {}, removeEventListener() {} },
});

// Interpolates like the real translation manager, so labels can be checked.
const shellWith = (extra = {}) => countingShell({ t: (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_, k) => String(values[k] ?? "")), ...extra });
const follow = { url: "/assets/themes/orion/wallpapers/orion-wave.webp", count: 11, mode: "dark", showing: "theme", provider: null, offline: false, interval: { ms: 1_800_000, from: "theme", clamped: false } };

test("Follow theme is the first provider and selected for someone who never chose", () => {
  const container = fakeContainer();
  const config = new BackgroundSelector({ target: "desktop" }).render(shellWith(), container, null, { follow });
  assert.equal(config.type, "dynamic");
  assert.equal(config.dynamicConfig.source, "theme");
  assert.equal(config.dynamicConfig.intervalMs, undefined, "no interval of the person's own");
  const html = container.innerHTML;
  assert.match(html, /<button class="bg-type-tab active" data-type="dynamic"/u, "the Dynamic tab is open");
  const select = html.match(/<select[^>]*id="dyn-source-desktop"[\s\S]*?<\/select>/u)[0];
  assert.match(select, /^<select[^>]*>\s*<option value="theme" data-i18n="Follow theme" selected>Follow theme<\/option>/u, "first and selected");
  assert.match(html, /Cycles 11 of the theme&#39;s wallpapers for dark mode\./u);
  const interval = html.match(/<select[^>]*id="dyn-interval-desktop"[\s\S]*?<\/select>/u)[0];
  assert.match(interval, /<option value="" data-i18n-skip selected>From theme: 30 min<\/option>/u);
  assert.match(interval, /<option value="900000"[^>]*>15 min<\/option>/u, "shorter choices for the theme's own pictures");
  assert.match(html, /id="dyn-interval-reset-desktop"[^>]*display: none/u, "no reset while the theme's interval applies");
});

test("an own interval shows with a reset back to the theme's; choosing it again drops it", async () => {
  const shell = shellWith();
  const container = fakeContainer();
  const config = { type: "dynamic", value: "", dynamicConfig: { source: "theme", intervalMs: 3_600_000 } };
  new BackgroundSelector({ target: "desktop" }).render(shell, container, config, { follow: { ...follow, interval: { ms: 3_600_000, from: "you" } } });
  assert.match(container.innerHTML, /<option value="3600000" data-i18n-skip selected>1 hour<\/option>/u);
  assert.match(container.innerHTML, /id="dyn-interval-reset-desktop"[^>]*display: inline-flex/u);
  await container.querySelector("#dyn-interval-reset-desktop").fire("click");
  assert.equal(config.dynamicConfig.intervalMs, undefined, "back to the theme's interval");
  assert.equal(shell.changes, 1, "saved at once");
  const select = container.querySelector("#dyn-interval-desktop");
  select.value = "900000";
  await select.fire("change", { target: { value: "900000" } });
  assert.equal(config.dynamicConfig.intervalMs, 900000);
});

test("leaving Follow theme for another provider, and coming back to it", async () => {
  const shell = shellWith();
  const container = fakeContainer();
  const config = { type: "dynamic", value: "", dynamicConfig: { source: "theme" } };
  new BackgroundSelector({ target: "desktop" }).render(shell, container, config, { follow });
  const source = container.querySelector("#dyn-source-desktop");
  await source.fire("change", { target: { value: "bing" } });
  assert.equal(config.dynamicConfig.source, "bing");
  assert.equal(config.dynamicConfig.intervalMs, 86_400_000, "an online source changes at most once a day");
  await source.fire("change", { target: { value: "theme" } });
  assert.equal(config.dynamicConfig.source, "theme");
  assert.equal(config.dynamicConfig.intervalMs, undefined, "Follow theme again uses the theme's interval");
  assert.equal(shell.changes, 2, "each choice is saved at once");
});

test("a provider theme says it downloads; offline it says the theme's own pictures show", () => {
  const online = fakeContainer();
  new BackgroundSelector({ target: "desktop" }).render(shellWith(), online, null, { follow: { ...follow, provider: { source: "bing" }, showing: "provider", interval: { ms: 86_400_000, from: "theme" } } });
  assert.match(online.innerHTML, /This theme&#39;s pictures come from Bing Image of the Day: one download a day, about 1 MB\./u);
  assert.doesNotMatch(online.innerHTML.match(/<select[^>]*id="dyn-interval-desktop"[\s\S]*?<\/select>/u)[0], /value="900000"/u, "no shorter interval for an online provider");
  const offline = fakeContainer();
  new BackgroundSelector({ target: "desktop" }).render(shellWith(), offline, null, { follow: { ...follow, provider: { source: "bing" }, showing: "fallback", offline: true } });
  assert.match(offline.innerHTML, /Offline: showing the theme&#39;s own pictures until the connection is back\./u);
});

test("the login screen has no Follow theme", () => {
  const container = fakeContainer();
  const config = new BackgroundSelector({ target: "login" }).render(shellWith(), container, null, {});
  assert.doesNotMatch(container.innerHTML, /value="theme"/u);
  assert.equal(config.type, "theme", "its default is the default style's picture");
});

test("the Background panel hands Follow theme's state to the selector and saves without reloading the desktop", async () => {
  const calls = [];
  const desktopFollow = { ...follow };
  const shell = shellWith({
    rpc: async (method, params) => {
      calls.push(method);
      if (method === "WallpaperRpc.getWallpapers") return { desktopConfig: { type: "dynamic", value: "", dynamicConfig: { source: "theme" } }, desktopFollow };
      if (method === "ThemeRpc.listWallpaperSets") return { sets: [] };
      return { success: true, params };
    },
  });
  const panel = new BackgroundPanel();
  let handed = null;
  panel.selector.render = (s, mount, config, options) => { handed = options; return config; };
  await panel.render(shell, fakeContainer());
  assert.equal(handed.follow, desktopFollow);
  await panel.save(shell);
  assert.ok(calls.includes("WallpaperRpc.saveBackgroundSettings"));
  assert.ok(!calls.includes("SystemRpc.reloadTarget"), "the desktop fades to the new picture; it is not reloaded");
});
