// Help's window laid out by a real browser engine: the list, a guide with a harmful text, the search, the links, and
// one pane at a time in a narrow window, in English, Tamil and Arabic, light and dark.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { findChrome } from "../../system-ui-server/tests/helpers/titlebar-layout.js";
import { hasLetters, inBrowser } from "../../system-ui-server/tests/helpers/app-in-browser.js";

const script = (theme) => `
  document.documentElement.dataset.bsTheme = document.documentElement.dataset.theme = "${theme}";
  const files = "org.appmage.Files", settings = "org.appmage.Settings";
  const guides = {
    "org.appmage.Help/usage": "# Using Help\\n\\nWords.\\n\\n[Files](https://example.org/) <img src=x onerror=\\"window.harmed=1\\"><script>window.harmed=1</" + "script>",
    "com.maker.Tea/usage": "# Té",
    [files + "/usage"]: "# Using Files\\n\\n[Sorting](sorting.md#by-name) [Out](../../../secret.md)\\n\\n| a | b |\\n|---|---|\\n| averyveryverylongwordthatneverbreaks | c |",
    [files + "/sorting"]: "# Sorting\\n\\n" + "Words.\\n\\n".repeat(60) + "## By name\\n\\n" + "Words.\\n\\n".repeat(60),
  };
  const calls = [];
  answers.rpc = async (method, params) => {
    calls.push([method, params]);
    if (method === "HelpRpc.listGuides") return { ok: true, apps: [
      { app: files, name: "Files", icon: "", start: files + "/usage", builtIn: true, guides: [{ reference: files + "/usage", title: "Using Files" }, { reference: files + "/sorting", title: "Sorting" }] },
      { app: settings, name: "Settings", icon: "", start: settings + "/panels/index", builtIn: true, guides: [] },
      { app: "com.maker.Tea", name: "Calendar", icon: "", start: "com.maker.Tea/usage", builtIn: false, guides: [] }] };
    if (method === "HelpRpc.getGuide") return guides[params.reference] ? { ok: true, reference: params.reference, app: params.reference.split("/")[0], builtIn: params.reference.startsWith("org.appmage."), title: guides[params.reference].match(/# (.*)/)[1], markdown: guides[params.reference] } : { ok: false, code: "GUIDE_NOT_FOUND" };
    if (method === "HelpRpc.searchGuides") return { ok: true, guides: params.query === "sort" ? [{ reference: files + "/sorting", app: files, appName: "Files", title: "Sorting", heading: "By name", section: "by-name", snippet: "<b>Words</b>" }] : [] };
    if (method === "DesktopAppRegistryRpc.launchApp") return { success: true };
    return null;
  };
  const app = await open(), $ = (selector) => document.querySelector(selector), seen = (node) => Boolean(node?.getClientRects().length);
  await until(() => app.apps && app.current, "the first guide");
  await wait(200);
  const out = { missing: [], problems: problems($(".help-app")) };
  out.first = { guide: app.current.reference, both: seen($(".help-side")) && seen($(".help-page")), harmed: window.harmed || 0, pictures: document.querySelectorAll(".help-guide img, .help-guide script").length, dir: $(".help-guide").dir };
  await app.show("com.maker.Tea"); await wait(100);
  out.maker = { name: $('[data-open="com.maker.Tea/usage"]').textContent.trim(), dir: $(".help-guide").dir, lang: $(".help-guide").lang };
  await app.show(files); await wait(100);
  out.files = { links: [...document.querySelectorAll(".help-guide a")].map((a) => a.getAttribute("href")), nested: document.querySelectorAll(".help-nested").length, marked: document.querySelectorAll('.help-open[aria-current="page"]').length, wide: document.documentElement.scrollWidth > innerWidth };
  $(".help-guide a").click();
  await until(() => app.current.reference === files + "/sorting", "the link"); await wait(100);
  out.sorting = { scrolled: $(".help-page").scrollTop > 100, back: app.past.length };
  await app.step(app.past, app.future);
  out.back = app.current.reference;
  await app.search("sort"); await wait(100);
  out.search = { hits: document.querySelectorAll(".help-hit").length, markup: document.querySelectorAll(".help-hit b").length, list: seen($(".help-side")) };
  $(".help-hit").click();
  await until(() => app.current.reference === files + "/sorting", "the hit"); await wait(100);
  out.hit = { page: seen($(".help-page")), scrolled: $(".help-page").scrollTop > 100 };
  await app.search("nothing"); out.nothing = $(".help-list").textContent.trim().length > 5;
  await app.show("org.appmage.None").catch(() => null);
  out.failed = Boolean($(".help-page [role=alert] button"));
  out.menu = app.menuModel.filter((item) => item.opensHelp).length;
  out.web = calls.some(([method]) => method === "DesktopAppRegistryRpc.launchApp");
  return out;`;

const chrome = await findChrome();
for (const [width, language, theme] of [[1280, "en", "dark"], [700, "en", "light"], [700, "ta", "dark"], [1280, "ar", "light"], [420, "en", "dark"]]) {
  test(`the window works at ${width} px in ${language}, ${theme}`, { skip: !chrome && "no Chrome on this computer", timeout: 120_000 }, async (t) => {
    if (!await hasLetters(language)) return t.skip(`no letters for ${language}`);
    const folder = process.env.APPMAGE_STILLS;
    if (folder) await mkdir(folder, { recursive: true });
    const out = await inBrowser(chrome, { app: "help", className: "OsHelpApp", language, width, script: script(theme), still: folder ? join(folder, `help-${width}-${language}-${theme}.png`) : null });
    assert.deepEqual(out.missing, [], "words without a translation");
    assert.deepEqual(out.problems, []);
    assert.deepEqual(out.first, { guide: "org.appmage.Help/usage", both: width > 600, harmed: 0, pictures: 0, dir: "ltr" });
    assert.deepEqual(out.maker, { name: "Calendar", dir: "auto", lang: "" }, "a maker's name and guide are left as they are");
    assert.deepEqual(out.files, { links: ["sorting.md#by-name", null], nested: 2, marked: 1, wide: false });
    assert.deepEqual(out.sorting, { scrolled: true, back: 3 });
    assert.equal(out.back, "org.appmage.Files/usage");
    assert.deepEqual(out.search, { hits: 1, markup: 0, list: true });
    assert.deepEqual(out.hit, { page: true, scrolled: true });
    assert.deepEqual([out.nothing, out.failed, out.menu, out.web], [true, true, 0, false]);
  });
}
