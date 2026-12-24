// Shell surfaces open fast and without layout jumps, and are timed for the speed budget.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (p) => readFile(new URL(p, import.meta.url), "utf8");

test("every transient surface open is timed from the server's request to its first frame", async () => {
  const overlay = await read("../src/client/components/overlays/OsSystemOverlay.js");
  assert.match(overlay, /timeSurfaceOpen\(request\.component, \{ requestedAt: request\.openedAt, requestId: request\.requestId \}\)/u);
  assert.match(overlay, /await timing\.painted\(\{ element:/u, "with the visible panel, so a jump after opening is measured");
});

test("a context menu and its submenus are placed before their first frame, not one frame later", async () => {
  const menu = await read("../src/client/components/overlays/OsContextMenu.js");
  const top = menu.slice(menu.indexOf("this.root.appendChild(menu);"), menu.indexOf("this.root.appendChild(menu);") + 1300);
  assert.match(top, /const placed = menu\.getBoundingClientRect\(\);\s*if \(config\.edge\) \{[\s\S]*menu\.style\[side\] = [\s\S]*menu\.style\.left = [\s\S]*menu\.style\.top = [\s\S]*requestAnimationFrame\(\(\) => \{\s*menu\.classList\.add\("active"\)/u);
  const sub = menu.slice(menu.indexOf("this.root.appendChild(panel);"), menu.indexOf("this.root.appendChild(panel);") + 900);
  assert.match(sub, /panel\.style\.left = `\$\{left\}px`;\s*panel\.style\.top = `\$\{top\}px`;\s*requestAnimationFrame\(\(\) => panel\.classList\.add\("active"\)\)/u);
});

test("the shortcut sheet has its full size from the first frame and reuses its list when reopened", async () => {
  const sheet = await read("../src/client/components/overlays/OsShortcutSheet.js");
  assert.match(sheet, /\.oss-card\{[^}]*block-size:min\(820px,calc\(100dvh - 2 \* var\(--oss-pad\)\)\);max-block-size/u, "a fixed size, so the loading card and the full list are the same size");
  assert.match(sheet, /const kept = this\.areas\?\.length \? this\.element\.querySelector\("\.oss-search"\) : null;/u);
  assert.match(sheet, /if \(changed \|\| !shown\)/u, "rebuilt only when the shortcuts changed");
});
