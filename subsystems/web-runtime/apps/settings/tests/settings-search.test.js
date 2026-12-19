import test from "node:test";
import assert from "node:assert/strict";
import { searchShell } from "./helpers/settings-search-fixture.js";

const highlighted = (buttons) => buttons.filter((b) => b.classList.contains("search-highlight")).map((b) => b.dataset.tab);

// The search box itself is the window title bar's (OsSettingsApp.titlebarSpec); the shell
// filters the real sidebar and the app's verify checks what the title bar shows.
test("Settings search changes the sidebar buttons and empty sections", () => {
  const { shell, buttons, sections } = searchShell();
  assert.deepEqual(shell.filterPanels(" Wi-Fi "), { query: " Wi-Fi " });
  assert.equal(shell.searchQuery, " Wi-Fi ");
  assert.deepEqual(buttons.map(button => button.style.display), ["none", "flex", "none"]);
  assert.deepEqual(sections.map(section => section.style.display), ["none", "", "none"], "a shown section keeps the kit's own layout");
  shell.filterPanels("");
  assert.ok(buttons.every(button => button.style.display === "flex"));
});

test("Settings sidebar replacement reapplies the real current query", () => {
  const { shell, buttons } = searchShell();
  shell.filterPanels("security");
  buttons.forEach(button => { button.style = {}; });
  shell.filterPanels(shell.searchQuery);
  assert.equal(shell.searchQuery, "security");
  assert.deepEqual(buttons.map(button => button.style.display), ["none", "none", "flex"]);
});

// "when typing it searches, should the top option get selected automatically?"
// The launcher pattern: the top result is highlighted while typing; nothing opens until Enter/click.
test("typing highlights the top result for sight and screen readers, and opens nothing", () => {
  const { shell, buttons, input } = searchShell(["Display", "Desktop Background", "Dock"], ["display", "background", "dock"]);
  const opened = [];
  shell.openPanel = (id) => opened.push(id);
  shell.searchHighlight.bindInput(input, {});
  shell.filterPanels("d");
  assert.deepEqual(highlighted(buttons), ["display"], "top result highlighted");
  assert.equal(buttons[0].getAttribute("aria-selected"), "true");
  assert.equal(input.getAttribute("aria-activedescendant"), buttons[0].id);
  assert.equal(buttons[0].id, "settings-nav-display");
  assert.equal(input.getAttribute("aria-controls"), "settings-sidebar-nav");
  assert.deepEqual(opened, [], "typing never navigates");
  shell.filterPanels("");
  assert.deepEqual(highlighted(buttons), [], "no query: nothing highlighted");
  assert.equal(input.getAttribute("aria-activedescendant"), null);
});

test("Up/Down move the highlight, a new query resets it to the top, Enter opens the highlighted page", async () => {
  const { shell, buttons, input } = searchShell(["Display", "Desktop Background", "Dock"], ["display", "background", "dock"]);
  const opened = [];
  shell.searchHighlight.bindInput(input, { sync: () => {}, open: async (id) => { opened.push(id); shell.activeTab = id; } });
  shell.filterPanels("d");
  assert.equal(input.key("ArrowDown").defaultPrevented, true);
  assert.deepEqual(highlighted(buttons), ["background"]);
  input.key("ArrowDown"); input.key("ArrowDown");
  assert.deepEqual(highlighted(buttons), ["display"], "Down wraps past the last result");
  input.key("ArrowUp");
  assert.deepEqual(highlighted(buttons), ["dock"], "Up wraps to the last result");
  shell.filterPanels("do");
  assert.deepEqual(highlighted(buttons), ["dock"], "only Dock matches");
  shell.filterPanels("d");
  assert.deepEqual(highlighted(buttons), ["display"], "a changed query starts at the top again");
  input.key("ArrowDown");
  shell.filterPanels("d"); // the title bar sends the same query again: the person's choice stays
  assert.deepEqual(highlighted(buttons), ["background"]);
  input.key("Enter");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(opened, ["background"]);
});

test("with no match the sidebar says so and Enter does nothing; Escape clears the search", async () => {
  const { shell, input, empty } = searchShell();
  const opened = [];
  let cleared = 0;
  shell.searchHighlight.bindInput(input, { open: async (id) => opened.push(id), clear: () => { cleared += 1; shell.filterPanels(""); } });
  shell.filterPanels("zzz");
  assert.equal(empty.hidden, false);
  assert.equal(empty.textContent, "No settings match \"{query}\"".replace("{query}", "zzz"));
  input.key("Enter");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(opened, [], "Enter with no results opens nothing");
  assert.equal(await shell.searchHighlight.open(), null);
  input.value = "zzz";
  assert.equal(input.key("Escape").defaultPrevented, true);
  assert.equal(cleared, 1);
  assert.equal(shell.searchQuery, "");
  assert.equal(empty.hidden, true);
  assert.equal(shell.activeTab, "appearance", "Escape stays on the page that was open");
});

test("Enter applies text the title bar has not sent yet, and outlines the matching setting on the page", async () => {
  const { shell, buttons, input, rows } = searchShell();
  const opened = [];
  shell.searchHighlight.bindInput(input, {
    sync: () => { if (input.value !== shell.searchQuery) shell.filterPanels(input.value); },
    open: async (id) => { opened.push(id); shell.activeTab = id; },
  });
  input.value = "wi-fi power";
  input.key("Enter");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(shell.searchQuery, "wi-fi power");
  assert.deepEqual(opened, [], "the label does not contain the whole query: no page matches");
  input.value = "wi-fi";
  input.key("Enter");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(opened, ["wifi"]);
  assert.equal(rows[1].classList.contains("os-assistant-row-flash"), true, "the Wi-Fi row is outlined");
  assert.equal(rows[0].classList.contains("os-assistant-row-flash"), false);
  assert.deepEqual(highlighted(buttons), ["wifi"]);
});
