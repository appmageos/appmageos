// The Assistant answers "what's the shortcut for..." from the guides, so a global shortcut
// written in a guide must be one the desktop really binds. Found 2026-12-05: guides said Super + T
// (terminal), Super + Tab (overview), PrtScn (screenshot) and Super + Ctrl + arrows (workspaces);
// none of those were bound. Global means it has Super, or Ctrl + Alt; in-app shortcuts (Ctrl + T
// in the Browser) belong to each app and are not checked here.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../../../../..");
const INI = path.join(ROOT, "mkosi.extra/etc/skel/.config/wayfire.ini");
// A lone Super press opens the launcher: the compositor plugin's super_tap_chorded, not wayfire.ini.
const PLUGIN_KEYS = new Set(["super"]);

const norm = (keys) => keys.map((k) => k.trim().toLowerCase().replace(/^key_/u, "").replace(/^(win|meta|windows)$/u, "super")
  .replace(/^control$/u, "ctrl").replace(/^return$/u, "enter").replace(/^(left|right|up|down) arrow$/u, "$1").replace(/^-$/u, "minus")).sort().join("+");

// Our own compositor plugins bind some keys in code (the magnifier's Super + Alt + =/-/0 and
// Super + Alt + scroll, appmage-a11y), with no wayfire.ini line: their defaults count when the
// plugin is loaded. A modifier-only binding ("<super> <alt>") is held while scrolling.
const PLUGIN_SRC = path.join(ROOT, "subsystems/wayfire-remote/src");

async function pluginBindings(ini) {
  const loaded = new Set((ini.match(/^plugins\s*=((?:.*\\\n)*.*)$/mu)?.[1] || "").split(/[\s\\]+/u).filter(Boolean));
  const keys = [];
  for (const dir of await readdir(PLUGIN_SRC, { withFileTypes: true }).catch(() => [])) {
    const files = dir.isDirectory() ? (await readdir(path.join(PLUGIN_SRC, dir.name))).map((f) => path.join(PLUGIN_SRC, dir.name, f)) : [path.join(PLUGIN_SRC, dir.name)];
    for (const file of files) {
      if (!file.endsWith(".cpp") || !loaded.has(path.basename(file, ".cpp"))) continue;
      const source = await readFile(file, "utf8");
      for (const [, value] of source.matchAll(/"((?:<(?:super|ctrl|alt|shift)>\s*)+(?:KEY_\w+)?)"/gu)) {
        keys.push(norm([...value.matchAll(/<(\w+)>|KEY_(\w+)/gu)].map((m) => m[1] || m[2])));
      }
    }
  }
  return keys;
}

export async function boundKeys() {
  const ini = await readFile(INI, "utf8");
  const keys = new Set([...PLUGIN_KEYS, ...await pluginBindings(ini)]);
  for (const [, value] of ini.matchAll(/^\s*\w+\s*=\s*(.*<(?:super|ctrl|alt|shift)>.*KEY_\w+.*)$/gmu)) {
    keys.add(norm([...value.matchAll(/<(\w+)>|KEY_(\w+)/gu)].map((m) => m[1] || m[2])));
  }
  return keys;
}

/** Every global shortcut a Markdown text names: `Super + E`, <kbd>Super</kbd> + <kbd>E</kbd>, "Left / Right" both. */
export function docShortcuts(markdown) {
  const text = markdown.replace(/<\/kbd>\s*\+\s*<kbd>/gu, " + ").replace(/<kbd>([^<]+)<\/kbd>/gu, "`$1`");
  const out = [];
  for (const [, code] of text.matchAll(/`([^`\n]{1,60})`/gu)) {
    if (!/\bsuper\b|\bctrl\s*\+\s*alt\b|\balt\s*\+\s*ctrl\b/iu.test(code) || /\.\.\.|…|=|\(/u.test(code)) continue;
    const parts = code.split("+").map((p) => p.trim()).filter(Boolean);
    const last = parts.pop() || "";
    for (const key of last.split("/").map((k) => k.trim()).filter(Boolean)) out.push(parts.length || key.toLowerCase() !== "super" ? [...parts, key] : [key]);
  }
  return out;
}

async function markdownFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== "node_modules") out.push(...await markdownFiles(full));
    else if (entry.name.endsWith(".md")) out.push(full);
  }
  return out;
}

test("docShortcuts finds backtick and kbd shortcuts and splits Left / Right", () => {
  assert.deepEqual(docShortcuts("Press `Super + Shift + S` or <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>Left</kbd>; `Ctrl + T` is in-app."),
    [["Super", "Shift", "S"], ["Ctrl", "Alt", "Left"]]);
  assert.deepEqual(docShortcuts("`Ctrl + Alt + Left / Right`").map(norm), ["alt+ctrl+left", "alt+ctrl+right"]);
});

test("every global shortcut in the guides is bound on the desktop", async () => {
  const bound = await boundKeys();
  const dirs = [path.join(ROOT, "project/docs/user"), path.join(ROOT, "project/docs/ai-agent")];
  for (const app of await readdir(path.join(ROOT, "subsystems/web-runtime/apps"))) dirs.push(path.join(ROOT, "subsystems/web-runtime/apps", app, "docs"));
  const wrong = [];
  for (const dir of dirs) {
    for (const file of await markdownFiles(dir)) {
      for (const keys of docShortcuts(await readFile(file, "utf8"))) {
        if (!bound.has(norm(keys))) wrong.push(`${path.relative(ROOT, file)}: ${keys.join(" + ")}`);
      }
    }
  }
  assert.deepEqual(wrong, [], "Shortcuts in the guides that the desktop does not bind (fix the guide or wayfire.ini)");
});

// Found 2026-12-05: Ctrl + Alt + Left/Right switched workspace and skipped tracks at once. The
// workspace keeps it; the media keys (KEY_NEXTSONG/KEY_PREVIOUSSONG) still skip tracks.
test("no key combination is bound twice on the desktop", async () => {
  const ini = await readFile(INI, "utf8");
  const owners = new Map();
  for (const [, name, value] of ini.matchAll(/^\s*(\w+)\s*=\s*(.*<(?:super|ctrl|alt|shift)>.*KEY_\w+.*)$/gmu)) {
    const keys = norm([...value.matchAll(/<(\w+)>|KEY_(\w+)/gu)].map((m) => m[1] || m[2]));
    owners.set(keys, [...(owners.get(keys) || []), name]);
  }
  assert.deepEqual([...owners].filter(([, names]) => names.length > 1), []);
});
