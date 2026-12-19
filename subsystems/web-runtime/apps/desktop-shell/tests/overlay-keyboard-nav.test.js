// Every panel and menu is usable from the keyboard. Quick Settings and the notification
// centre had no key handling at all (Tab only, nothing focused on open); context-menu submenus
// could only be opened with the pointer, and Escape inside one closed the whole menu.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pickInDirection, ownsArrows, menuIndex } from "../src/client/components/overlays/overlayKeyboardNav.js";

const read = (p) => readFile(new URL(`../src/client/components/overlays/${p}`, import.meta.url), "utf8");
const box = (left, top, width = 80, height = 60) => ({ left, top, width, height });

// The Quick Settings toggle grid: two rows of three, plus a wide slider row underneath.
const grid = [box(0, 0), box(100, 0), box(200, 0), box(0, 80), box(100, 80), box(200, 80), box(0, 160, 280, 30)];

test("arrows move to the control that lies that way on screen", () => {
  assert.equal(pickInDirection(grid[0], grid, "ArrowRight"), 1);
  assert.equal(pickInDirection(grid[1], grid, "ArrowDown"), 4, "straight down, not diagonally");
  assert.equal(pickInDirection(grid[4], grid, "ArrowUp"), 1);
  assert.equal(pickInDirection(grid[5], grid, "ArrowLeft"), 4, "stays in its row");
  assert.equal(pickInDirection(grid[4], grid, "ArrowDown"), 6, "down to the wide row below");
  assert.equal(pickInDirection(grid[2], grid, "ArrowRight"), -1, "nothing further right");
  assert.equal(pickInDirection(grid[0], grid, "ArrowUp"), -1);
});

test("text boxes and sliders keep their own arrow keys", () => {
  const el = (tagName, type, extra = {}) => ({ tagName, type, closest: () => null, ...extra });
  assert.equal(ownsArrows(el("INPUT", "search")), true);
  assert.equal(ownsArrows(el("INPUT", "range")), true);
  assert.equal(ownsArrows(el("TEXTAREA")), true);
  assert.equal(ownsArrows(el("INPUT", "checkbox")), false);
  assert.equal(ownsArrows(el("BUTTON")), false);
  assert.equal(ownsArrows(el("DIV", undefined, { closest: () => ({}) })), true, "a widget can claim them with data-own-arrows");
});

test("menus: Up/Down wrap, Home/End jump", () => {
  assert.equal(menuIndex("ArrowDown", -1, 4), 0);
  assert.equal(menuIndex("ArrowDown", 3, 4), 0);
  assert.equal(menuIndex("ArrowUp", 0, 4), 3);
  assert.equal(menuIndex("Home", 2, 4), 0);
  assert.equal(menuIndex("End", 0, 4), 3);
  assert.equal(menuIndex("Enter", 0, 4), null);
});

test("Quick Settings and notifications take arrow keys and focus their first control on open", async () => {
  for (const file of ["OsQuickSettings.js", "OsNotificationCenter.js"]) {
    const source = await read(file);
    assert.match(source, /new OverlayKeyboardNav\(root\)\.attach\(\)/u, `${file} attaches keyboard navigation`);
    assert.match(source, /keyboardNav\?\.focusFirst\(\)/u, `${file} focuses its first control when opened`);
  }
  assert.match(await read("OsQuickSettings.js"), /class="quick-media-info" role="button" tabindex="0"/u, "the media card is reachable");
});

test("context-menu submenus open, move and close from the keyboard", async () => {
  const source = await read("OsContextMenu.js");
  assert.match(source, /menu-submenu-open-keyboard/u, "the arrow toward a submenu opens it");
  assert.match(source, /focusSubmenuFirst\(openSubmenu\?\.panel\)/u, "with its first item focused");
  assert.match(source, /panel\.addEventListener\("keydown"[\s\S]*e\.key === "Escape"[\s\S]*anchorRow\.focus\(\)/u, "Escape closes just the submenu");
  assert.match(source, /aria-haspopup", "menu"/u);
});
