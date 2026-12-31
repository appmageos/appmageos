// Shortcut questions are answered from the live bindings (2026-12-06: the Assistant said Super+F
// for Files from memory; the binding is Super+E).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { keysOf, parseShortcuts, findShortcuts } from "../src/server/desktop/ShortcutList.js";

const ini = await readFile(new URL("../../../../../mkosi.extra/usr/share/factory/etc/skel/.config/wayfire.ini", import.meta.url), "utf8");
const list = parseShortcuts(ini);
const one = (about) => findShortcuts(list, about).shortcuts.map((s) => s.keys);

test("keys read as people say them", () => {
  assert.equal(keysOf("<super> <shift> KEY_S"), "Super + Shift + S");
  assert.equal(keysOf("<alt> KEY_TAB"), "Alt + Tab");
  assert.equal(keysOf("none"), null);
});

test("the shipped bindings answer the common questions", () => {
  assert.deepEqual(one("how do I open files with the keyboard?"), ["Super + E"]);
  assert.deepEqual(one("what's the shortcut for quick settings?"), ["Super + S"]);
  assert.deepEqual(one("which keys show all my workspaces?"), ["Super + W"]);
  assert.deepEqual(one("make a window full screen"), ["Super + F"]);
  assert.deepEqual(one("window menu"), ["Alt + Space"]);
  assert.ok(list.length > 30, "every binding is listed");
  assert.equal(findShortcuts(list, "zzz").matched, false, "nothing fits: all are given");
  assert.ok(!list.some((s) => /command /u.test(s.does)), "no raw option names for the command bindings");
});

test("a binding with a touchpad gesture alternative still lists its keys", () => {
  assert.equal(keysOf("<super> KEY_W | swipe up 3 | swipe up 4"), "Super + W");
  assert.equal(keysOf("swipe up 3"), null);
});

test("regression: words match whole words, so \"screenshot screen\" finds the whole-screen capture, not the toolbar", async () => {
  const { readFile } = await import("node:fs/promises");
  const ini = await readFile(new URL("../../../../../mkosi.extra/etc/skel/.config/wayfire.ini", import.meta.url), "utf8");
  const all = parseShortcuts(ini);
  const keysFor = (about) => findShortcuts(all, about).shortcuts.map((s) => s.keys);
  assert.deepEqual(keysFor("screenshot screen"), ["Shift + Print Screen"]);
  assert.deepEqual(keysFor("screen record"), ["Super + Shift + R"]);
  assert.deepEqual(keysFor("screenshot window"), ["Alt + Print Screen"]);
});

test("the list names keys as they are printed on the person's keyboard", () => {
  const files = (letters) => parseShortcuts("[command]\nbinding_files = <super> KEY_Q\ncommand_files = x", letters)[0].keys;
  assert.equal(files({ KeyQ: "a" }), "Super + A");
  assert.equal(files(), "Super + Q");
});
