// Settings > Launcher & Search: an app hidden from the launcher is shown as hidden when the page opens again, and nothing
// is invented or silent when a call fails.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";
import { countingShell, fakeContainer } from "./helpers/panel-harness.js";

ownGlobals({ window: {}, document: { querySelector: () => null } });
const { default: LauncherAppsPanel } = await import("../src/client/components/panels/LauncherAppsPanel.js");
const down = new Error("ECONNREFUSED raw");
const APPS = [{ id: "org.appmage.Files", name: "Files", visible: true }, { id: "com.example.Draw", name: "Draw", visible: false }, { id: "com.example.Note", name: "Note", visible: true }];
const PROVIDERS = [{ id: "files", label: "Files & Folders" }];

function open(answers = {}, t = (key) => key) {
  const all = { "DesktopAppRegistryRpc.listApps": APPS, "OmniSearchRpc.listProviders": PROVIDERS, ...answers };
  const shell = countingShell({ t, rpc: async (method) => { const answer = all[method]; if (answer instanceof Error) throw answer; return structuredClone(answer ?? {}); } });
  return { shell, panel: new LauncherAppsPanel(), container: fakeContainer() };
}

test("an app hidden from the launcher is off, and the count leaves it out", async () => {
  const { panel, shell, container } = open();
  await panel.render(shell, container);
  assert.match(container.innerHTML, /data-id="com\.example\.Draw" >/u);
  assert.match(container.innerHTML, /data-id="com\.example\.Note" checked>/u);
  assert.match(container.innerHTML, /2 \/ 3 Shown/u);
});

test("apps or search providers that can't be read are not invented", async () => {
  for (const method of ["DesktopAppRegistryRpc.listApps", "OmniSearchRpc.listProviders"]) {
    const { panel, shell, container } = open({ [method]: down });
    await assert.rejects(panel.render(shell, container), down);
    assert.equal(container.innerHTML, "");
  }
});

test("hiding an app says whether it worked, and a failure puts the switch back", async () => {
  for (const [answer, checked, said] of [[down, true, "Could not save that change."], [{ success: true }, false, "Saved"]]) {
    const { panel, shell, container } = open({ "DesktopAppRegistryRpc.toggleAppVisibility": answer });
    await panel.render(shell, container);
    await panel.bindEvents(shell, container);
    const toggle = container.querySelector(".app-visibility-toggle");
    toggle.checked = false;
    await toggle.onchange();
    assert.deepEqual([toggle.checked, shell.statuses.at(-1).text], [checked, said]);
  }
});

test("the number of results is in the person's language", async () => {
  const { panel, shell, container } = open({}, (key) => `~${key}`);
  await panel.render(shell, container);
  assert.match(container.innerHTML, />~20 results</u);
  assert.doesNotMatch(container.innerHTML, /10ms/u);
});

test("search sources and the number of results that were not saved go back, and the page says so", async () => {
  const { panel, shell, container } = open({ "OSConfigurationRpc.saveSettings": down, "OSConfigurationRpc.getSettings": { maxResults: 12 } });
  await panel.render(shell, container);
  await panel.bindEvents(shell, container);
  const results = container.querySelector("#omnisearch-max-results"), source = container.querySelector(".provider-toggle");
  results.value = "50";
  await results.fire("change");
  assert.deepEqual([results.value, panel.omniConfig.maxResults, shell.statuses.at(-1)?.text], ["12", 12, "Could not save that change."]);
  source.dataset.id = "files"; source.checked = false;
  await source.fire("change");
  assert.deepEqual([source.checked, panel.omniConfig.providers, shell.statuses.length], [true, {}, 2]);
});
