// A window with a closed inside keeps what is typed in it: the page behind can't see that a field in there has the keyboard,
// so "type anywhere to search" and the app's own keys would take the letters.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openRecoveryKeyEntry, openRecoveryKeyReveal } from "../src/client/components/OsRecoveryKeyReveal.js";

const APPS = fileURLToPath(new URL("../..", import.meta.url));

/** Opens a window in a page of plain objects and presses keys in it: the keys that the page behind saw. */
async function pageSees(t, open) {
  t.mock.timers.enable({ apis: ["setInterval"] }); // the window reports every 20 seconds that it is shown
  const old = globalThis.document, listeners = [];
  const element = () => ({ hidden: false, style: {}, dataset: {}, addEventListener() {}, setAttribute() {}, removeAttribute() {}, appendChild() {}, append() {}, focus() {}, remove() {}, querySelector: () => element(), querySelectorAll: () => [] });
  const root = { ...element(), innerHTML: "", addEventListener: (type, run) => listeners.push([type, run]) };
  globalThis.document = { ...element(), activeElement: null, body: element(), documentElement: element(), removeEventListener() {}, createElement: () => ({ ...element(), attachShadow: () => root }) };
  t.after(() => { globalThis.document = old; });
  void open();
  const seen = [];
  for (const key of ["a", "2", "Backspace", "Enter", "v"]) {
    let stopped = false;
    for (const [type, run] of listeners) if (type === "keydown") run({ key, ctrlKey: key === "v", stopPropagation() { stopped = true; }, preventDefault() { assert.fail(`${key} was swallowed`); } });
    if (!stopped) seen.push(key);
  }
  return seen;
}

test("what is typed into the window for a key or a limit does not reach the page", async (t) => {
  assert.deepEqual(await pageSees(t, () => openRecoveryKeyEntry({ title: "Limit", fields: [{ name: "gb", label: "Limit in GB" }] })), []);
});
test("nor what is typed into the window that shows a key", async (t) => {
  assert.deepEqual(await pageSees(t, () => openRecoveryKeyReveal({ key: "cbfhrcvn-hdbrjjgf-ldglbvfe-dfjtbhul-ihtvcrdr-lhlbgjlj-ntgkuvtu-gcdthufe", title: "Key" })), []);
});
test("every closed inside in the client code keeps its keys", async () => {
  const lacking = [];
  let closed = 0;
  for (const app of await readdir(APPS)) {
    const client = path.join(APPS, app, "src/client");
    for (const file of await readdir(client, { recursive: true }).catch(() => [])) {
      if (!file.endsWith(".js") || /(^|\/)vendor\//u.test(file)) continue;
      const text = await readFile(path.join(client, file), "utf8");
      const made = text.match(/attachShadow\(\{[^}]*mode:\s*["']closed["']/gu)?.length || 0;
      closed += made;
      if (made > (text.match(/^\s*keepKeys\(/gmu)?.length || 0)) lacking.push(`${app}/${file}`);
    }
  }
  assert.ok(closed >= 2, "The search found none");
  assert.deepEqual(lacking, []);
});
