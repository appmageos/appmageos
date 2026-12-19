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

const here = path.dirname(fileURLToPath(import.meta.url));
const sdk = path.resolve(here, "../../../experience-host/assets/sdk/asset-set.js");

function installDom() {
  const nodes = new Map();
  globalThis.window = globalThis;
  globalThis.CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init?.detail; } };
  globalThis.document = {
    body: { appendChild(el) { nodes.set(el.id, el); el.remove = () => nodes.delete(el.id); } },
    createElement() { return { style: {}, id: "", textContent: "" }; },
    getElementById: (id) => nodes.get(id) || null,
  };
  return nodes;
}

async function makeSet() {
  const nodes = installDom();
  await import(pathToFileURL(sdk).href);
  const ctx = { emitEvent() {}, recordError() {}, scheduler: { invalidate() {} }, events: { dispatchEvent() {} } };
  const set = new globalThis.AppMageExperienceSDK.AssetSet(ctx);
  return { set, nodes };
}

function ready(set, logicalId, metadata, contentHash) {
  set._requirements.set(logicalId, { logicalId, status: "downloading", onReady() {} });
  set._onAssetReady({ logicalId, ok: true, localPath: "/x", contentHash, metadata });
}

test("licence-required asset is registered and shown on screen", async () => {
  const { set, nodes } = await makeSet();
  ready(set, "heart", { id: "hra:heart", name: "Heart", license: "CC-BY-4.0", attribution: "Heart by HRA, CC BY 4.0" }, "h1");
  assert.equal(set.getCredits().length, 1);
  assert.equal(set.getCredits()[0].required, true);
  assert.match(nodes.get("appmage-credits").textContent, /Heart by HRA/);
});

test("CC0 asset is recorded but not displayed", async () => {
  const { set, nodes } = await makeSet();
  ready(set, "rock", { id: "polyhaven:rock", license: "CC0" }, "r1");
  assert.equal(set.getCredits().length, 1);
  assert.equal(set.getCredits()[0].required, false);
  assert.equal(nodes.has("appmage-credits"), false);
});

test("dispose removes the credit strip", async () => {
  const { set, nodes } = await makeSet();
  ready(set, "heart", { id: "hra:heart", license: "CC-BY-4.0", attribution: "x" }, "h1");
  set.dispose();
  assert.equal(nodes.has("appmage-credits"), false);
  assert.equal(set.getCredits().length, 0);
});
