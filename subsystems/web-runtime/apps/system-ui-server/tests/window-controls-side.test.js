// Window controls follow the theme's side in every window size and mode. In narrow and mini
// windows the drag spacer is hidden, which left the controls on the left in every style
// (Media mini player, review 2026-12-06).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("window controls are pushed to the end by themselves, and only a left-side theme moves them", async () => {
  const shell = await readFile(new URL("../src/client/components/app-shell/OsAppShellBase.js", import.meta.url), "utf8");
  assert.match(shell, /\.oas-window-controls \{ margin-inline-start: auto; \}/u);
  // Not inside a media query or a mini-only rule: it applies at every size and mode.
  const line = shell.split("\n").find((l) => l.includes(".oas-window-controls { margin-inline-start: auto; }"));
  assert.doesNotMatch(line, /data-window-mode|@media/u);
  const ux = await readFile(new URL("../src/client/assets/theme-ux.css", import.meta.url), "utf8");
  assert.match(ux, /data-titlebar-side="left"\] \.oas-chrome \.oas-window-controls \{[^}]*margin-inline-start: 0;/u);
});
