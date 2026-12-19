import test, { after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Bun runs every test file in one process: put back the globals this file
// replaces, or later files inherit the stubs (they broke the i18n tests).
const savedGlobals = Object.fromEntries(["window", "document", "CustomEvent"].map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
after(() => {
  for (const [key, descriptor] of Object.entries(savedGlobals)) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
  }
});

const sdkDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../experience-host/assets/sdk");

async function load() {
  const nodes = new Map();
  globalThis.window = globalThis;
  globalThis.document = {
    body: { appendChild(el) { nodes.set(el.id, el); el.remove = () => nodes.delete(el.id); } },
    createElement: () => ({ style: {}, id: "", textContent: "" }),
    getElementById: (id) => nodes.get(id) || null,
  };
  await import(pathToFileURL(path.join(sdkDir, "entity.js")).href);
  await import(pathToFileURL(path.join(sdkDir, "world.js")).href);
  const { Entity, World } = globalThis.AppMageExperienceSDK;
  return { Entity, World, nodes };
}

test("entities default to unclassified and show no badge", async () => {
  const { Entity, World, nodes } = await load();
  const w = new World({});
  w.addEntity(new Entity("a"));
  assert.equal(w.fidelityReport().counts.unclassified, 1);
  assert.equal(nodes.has("appmage-fidelity"), false);
});

test("illustrative entities show a badge with their note and appear in describe()", async () => {
  const { Entity, World, nodes } = await load();
  const w = new World({});
  w.addEntity(new Entity("p")).setFidelity("illustrative", "not to scale");
  assert.match(nodes.get("appmage-fidelity").textContent, /not to scale/);
  assert.equal(w.describe().entities[0].fidelity.class, "illustrative");
  assert.equal(w.describe().fidelity.counts.illustrative, 1);
});

test("unknown class is rejected", async () => {
  const { Entity } = await load();
  assert.throws(() => new Entity("x").setFidelity("fake"));
});
