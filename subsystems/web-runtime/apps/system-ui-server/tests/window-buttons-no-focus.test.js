// Window buttons (in-window title bar and the panel's window controls) are not tab stops and
// don't take focus on click, so a focus ring never sticks on them (review 2026-12-06).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const files = [
  "../src/client/components/app-shell/TitlebarControls.js",
  "../../desktop-shell/src/client/components/applets/WindowControlsApplet.js",
];

test("window buttons never take focus from a click", async () => {
  for (const rel of files) {
    const src = await readFile(new URL(rel, import.meta.url), "utf8");
    assert.match(src, /tabIndex = -1/u, `${rel}: not a tab stop`);
    assert.match(src, /addEventListener\??\.?\("mousedown", \(event\) => event\.preventDefault\(\)\)/u, `${rel}: no focus on click`);
  }
});
