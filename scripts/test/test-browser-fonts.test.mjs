// The browser of a layout test gets few fonts (scripts/lib/test-browser-fonts.mjs). Text must still have a width: without
// a font Chrome lays out nothing, and every layout "fits".
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { browserFonts } from "../lib/test-browser-fonts.mjs";

const run = promisify(execFile);
const browser = ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find((file) => existsSync(file));
const folder = async (t) => { const dir = await mkdtemp(path.join(os.tmpdir(), "browser-fonts-")); t.after(() => rm(dir, { recursive: true, force: true })); return dir; };
const hasTools = await run("fc-match", ["sans-serif"]).then(() => true, () => false);

test("five fonts at most, and a second page in the same folder works", { skip: !hasTools && "no fc-match" }, async (t) => {
  const dir = await folder(t), first = await browserFonts(dir), second = await browserFonts(dir);
  assert.equal(first.FONTCONFIG_FILE, second.FONTCONFIG_FILE);
  assert.match(await readFile(first.FONTCONFIG_FILE, "utf8"), /<dir>[^<]*\/fonts<\/dir>/u);
  const { length } = await readdir(path.join(dir, "fonts"));
  assert.ok(length >= 1 && length <= 5, `${length} fonts`);
});

test("without fontconfig's tools the browser keeps its own fonts", async (t) => {
  const given = { PATH: "/nonexistent" };
  assert.equal(await browserFonts(await folder(t), given), given);
});

test("text has a width in every font a page may name", { skip: (!browser && "no headless Chrome/Chromium on this host") || (!hasTools && "no fc-match") }, async (t) => {
  const dir = await folder(t), page = path.join(dir, "page.html");
  await writeFile(page, `<!doctype html><body><pre id="out"></pre><script>
    const width = (font) => { const s = document.createElement("span"); s.style.cssText = "position:absolute;white-space:nowrap;font:20px " + font; s.textContent = "iiiiii"; document.body.append(s); return Math.round(s.getBoundingClientRect().width); };
    document.getElementById("out").textContent = JSON.stringify(["sans-serif", "Inter", "NoSuchFont", "monospace"].map(width));</script>`);
  const { stdout } = await run(browser, ["--headless=new", "--disable-gpu", "--no-sandbox", `--user-data-dir=${path.join(dir, "profile")}`, "--dump-dom", `file://${page}`], { env: await browserFonts(dir), timeout: 60_000 });
  const [sans, inter, unknown, mono] = JSON.parse(/<pre id="out">(.*?)<\/pre>/u.exec(stdout)[1]);
  assert.ok(sans > 0, "no font: nothing would be laid out");
  assert.ok(inter > 0);
  assert.ok(unknown > 0, "a font that isn't there is shown in another one");
  assert.ok(mono > sans, "a monospace font of its own");
});

test("every test that starts a browser uses them", async () => {
  const root = path.resolve(import.meta.dirname, "../.."), { stdout } = await run("git", ["grep", "-l", "--untracked", "-e", "--headless=new", "--", "subsystems/web-runtime/apps/*/tests/*.js", "scripts/test"], { cwd: root });
  const without = [];
  for (const file of stdout.trim().split("\n")) if (!/browserFonts\(/u.test(await readFile(path.join(root, file), "utf8"))) without.push(file);
  assert.deepEqual(without, []);
});
