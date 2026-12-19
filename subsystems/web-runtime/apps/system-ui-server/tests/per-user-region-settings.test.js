// Language, formats and keyboard are the person's own: Settings and the
// installer's region page save them per user; the system locale and keymap are only the greeter's
// and new users' defaults, set at install time. Nothing writes them system-wide at runtime.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import KeyboardLayout from "../src/server/helpers/os-config/KeyboardLayout.js";

const HELPERS = new URL("../src/server/helpers/os-config/", import.meta.url);

test("no settings helper changes the system locale or keymap at runtime", async () => {
  for (const name of (await readdir(HELPERS)).filter(n => n.endsWith(".js") && !n.includes("transpiled"))) {
    const source = await readFile(new URL(name, HELPERS), "utf8");
    assert.doesNotMatch(source, /localectl set-|set-x11-keymap|set-keymap|set-locale|locale1\.SetLocale|SetVConsoleKeyboard|SetX11Keyboard/u, name);
    assert.doesNotMatch(source, /writeFile[^;\n]*["'`]\/etc\//u, `${name} writes nothing under /etc`);
  }
});

test("the keyboard Settings shows is the person's own, else the system default", async () => {
  const own = new KeyboardLayout({ getSettings: async name => (name === "keyboard-layout" ? { layout: "in" } : {}) });
  assert.equal((await own.getKeyboardState()).layout, "in");
  const fallback = new KeyboardLayout({ getSettings: async () => ({}) });
  fallback.systemKeyboardState = async () => fallback.layoutState("de");
  assert.equal((await fallback.getKeyboardState()).layout, "de", "unset: the system's (the greeter's) default");
  assert.ok((await own.getKeyboardState()).layoutsList.length > 0);
});
