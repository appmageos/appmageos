// What a person (or the Assistant) makes for the desktop is checked before it is
// installed and read back after: a theme must be readable and its own; a widget or panel applet
// is one self-contained HTML file run sandboxed with no network.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ThemeService from "../src/server/services/ThemeService.js";
import { checkExtension, installFolder, listInstalled, readInstalled, removeInstalled, validateFolder, wrapExtensionHtml, EXTENSION_CSP } from "../src/server/desktop/UserExtensions.js";
import { allThemeManifests, themeManifest } from "./helpers/theme-manifests.js";

const SYSTEM = path.resolve(import.meta.dirname, "../src/server/defaults/themes");

async function themeService() {
  const home = await mkdtemp(path.join(os.tmpdir(), "user-theme-"));
  const userDir = path.join(home, ".config", "appmage", "themes");
  const svc = Object.create(ThemeService.prototype);
  svc.getDirectories = async () => ({ systemDir: SYSTEM, userDir, user: { home } });
  svc.configService = { chownToUser() {} };
  Object.defineProperty(svc, "log", { value: { info() {}, warn() {}, error() {} } });
  return { svc, userDir };
}

const orion = async () => themeManifest("orion");
async function sunset() {
  const base = await orion();
  delete base.flagship; delete base.default; delete base.looksLike;
  delete base.wallpaper; // Orion's pictures are in Orion's folder, not this theme's
  return { ...base, id: "sunset", name: "Sunset", tokens: { light: { ...base.tokens.light, "--os-accent-default": "#e8590c" }, dark: { ...base.tokens.dark, "--os-accent-default": "#ff922b" } } };
}

test("a theme made from a shipped one installs, is listed, and says how to switch to it", async () => {
  const { svc } = await themeService();
  const result = await svc.installTheme(await sunset());
  assert.equal(result.ok, true);
  assert.equal(result.verified, true);
  assert.match(result.next, /setDesktopStyle/u);
  assert.ok((await svc.listThemes()).some((t) => t.id === "sunset"));
});

test("unreadable text is refused before anything is written, with the measured contrast", async () => {
  const { svc, userDir } = await themeService();
  const theme = await sunset();
  theme.tokens.light = { ...theme.tokens.light, "--os-surface-0": "#ffffff", "--os-text-primary": "#dddddd" };
  const checked = await svc.validateTheme(theme);
  assert.equal(checked.ok, false);
  assert.ok(checked.errors.some((e) => /--os-text-primary is 1\.\d+:1/u.test(e)), checked.errors.join("\n"));
  await assert.rejects(svc.installTheme(theme), { code: "INVALID_THEME" });
  assert.deepEqual(await readdir(userDir).catch(() => []), [], "nothing written");
});

test("a theme can't take a shipped theme's id, lack a mode, or load from the network", async () => {
  const { svc } = await themeService();
  const copy = { ...(await sunset()), id: "orion" };
  assert.ok((await svc.validateTheme(copy)).errors.some((e) => /comes with the system/u.test(e)));
  const oneMode = await sunset(); delete oneMode.tokens.dark;
  assert.ok((await svc.validateTheme(oneMode)).errors.some((e) => /tokens\.dark/u.test(e)));
  const remote = await sunset(); remote.tokens.dark["--os-surface-image"] = "url(https://example.com/x.png)";
  assert.ok((await svc.validateTheme(remote)).errors.some((e) => /no network URLs/u.test(e)));
});

test("every shipped theme passes the same checks once given its own id", async () => {
  const { svc } = await themeService();
  for (const { theme } of allThemeManifests()) {
    delete theme.flagship; delete theme.default;
    const checked = await svc.validateTheme({ ...theme, id: `copy-of-${theme.id}` });
    assert.deepEqual(checked.errors, [], theme.id);
  }
});

async function home() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "user-ext-"));
  const src = path.join(dir, "Projects", "pomodoro");
  await mkdir(src, { recursive: true });
  await writeFile(path.join(src, "extension.json"), JSON.stringify({ id: "pomodoro", name: "Pomodoro", kind: "widget", entry: "index.html", icon: "hourglass", size: { w: 260, h: 180 } }));
  await writeFile(path.join(src, "index.html"), "<div id=t>25:00</div><script>let s=1500;setInterval(()=>{s--;t.textContent=`${Math.floor(s/60)}:${String(s%60).padStart(2,'0')}`},1000)</script>");
  return { dir, src };
}

test("a widget folder validates, installs, lists, reads back wrapped in the no-network policy, and removes", async () => {
  const { dir } = await home();
  const checked = await validateFolder(dir, "~/Projects/pomodoro");
  assert.equal(checked.ok, true, checked.errors?.join(" "));
  const installed = await installFolder(dir, "~/Projects/pomodoro");
  assert.equal(installed.extension.id, "pomodoro");
  assert.deepEqual((await listInstalled(dir)).map((x) => x.id), ["pomodoro"]);
  const { html } = await readInstalled(dir, "pomodoro");
  const wrapped = wrapExtensionHtml(html, ":root{--os-text-primary:#fff}");
  assert.ok(wrapped.indexOf(EXTENSION_CSP) < wrapped.indexOf("<script>"), "the policy comes before the extension's markup");
  assert.match(EXTENSION_CSP, /default-src 'none'/u);
  await removeInstalled(dir, "pomodoro");
  assert.deepEqual(await listInstalled(dir), []);
});

test("bad folders are refused with reasons, and nothing outside home is read", async () => {
  const { dir, src } = await home();
  await writeFile(path.join(src, "extension.json"), JSON.stringify({ id: "Bad Id", name: "", kind: "gadget" }));
  const checked = await validateFolder(dir, src);
  assert.equal(checked.ok, false);
  assert.ok(checked.errors.some((e) => e.startsWith("id:")) && checked.errors.some((e) => e.startsWith("kind:")) && checked.errors.some((e) => e.startsWith("name:")));
  await assert.rejects(installFolder(dir, src), { code: "INVALID_EXTENSION" });
  await assert.rejects(validateFolder(dir, "/etc"), { code: "OUTSIDE_HOME" });
  await assert.rejects(validateFolder(dir, "~/../../etc"), { code: "OUTSIDE_HOME" });
});

test("network use is a warning: the sandbox would silently block it", async () => {
  const { dir, src } = await home();
  await writeFile(path.join(src, "index.html"), "<img src='https://example.com/a.png'><script>fetch('https://api.example.com')</script>");
  const checked = await validateFolder(dir, src);
  assert.equal(checked.ok, true);
  assert.ok(checked.warnings.some((w) => /no network access/u.test(w)));
});

test("an extension folder the OS prepared outside home installs when trusted; a named one stays refused", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "ext-home-"));
  const staged = await mkdtemp(path.join(os.tmpdir(), "ext-staged-"));
  await writeFile(path.join(staged, "extension.json"), JSON.stringify({ id: "staged-clock", name: "Staged", kind: "widget", entry: "index.html" }));
  await writeFile(path.join(staged, "index.html"), "<div>hi</div>");
  await assert.rejects(installFolder(home, staged), { code: "OUTSIDE_HOME" });
  const installed = await installFolder(home, staged, { trusted: true });
  assert.equal(installed.extension.id, "staged-clock");
});

test("a widget declares the live data it receives; unknown channels are refused; the frame gets the receiver", async () => {
  const ok = checkExtension({ id: "live-weather", name: "Weather", kind: "widget", channels: ["weather"] }, "<script>appmage.on('weather', d => d)</script>");
  assert.deepEqual(ok.errors, []);
  const bad = checkExtension({ id: "live-weather", name: "Weather", kind: "widget", channels: ["stocks"] }, "<div>x</div>");
  assert.match(bad.errors.join(" "), /channels: .*weather/u);
  const guessed = checkExtension({ id: "live-weather", name: "Weather", kind: "widget", channels: ["weather"] }, "<script>addEventListener('os-channel-message', e => e)</script>");
  assert.match(guessed.warnings.join(" "), /appmage\.on/u);
  assert.match(wrapExtensionHtml("<div></div>"), /window\.appmage=Object\.freeze/u);
});
