// Every service the installer's backend asks for by name must be its own or declared in
// app.json backend.sharedServices: an undeclared one fails with SERVICE_NOT_FOUND in the live
// session, which once silently dropped the carried AppMage Account and settings (2026-12-17).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";

const root = new URL("../", import.meta.url);

async function serverSources(dir = new URL("src/server/", root)) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const url = new URL(entry.name + (entry.isDirectory() ? "/" : ""), dir);
    if (entry.isDirectory()) out.push(...await serverSources(url));
    else if (/\.m?js$/.test(entry.name) && !entry.name.includes(".transpiled.")) out.push(await readFile(url, "utf8"));
  }
  return out;
}

test("the installer backend declares every shared service it asks for", async () => {
  const manifest = JSON.parse(await readFile(new URL("app.json", root), "utf8"));
  const shared = new Set(manifest.backend?.sharedServices || []);
  const own = new Set((await readdir(new URL("src/server/services/", root))).map(name => name.replace(/\.m?js$/, "")));
  const asked = new Set();
  for (const source of await serverSources()) {
    for (const match of source.matchAll(/\b([A-Z][A-Za-z0-9]*Service)\b/g)) {
      if (/getService\(/.test(source) && source.includes(`"${match[1]}"`)) asked.add(match[1]);
    }
  }
  const missing = [...asked].filter(name => !own.has(name) && !shared.has(name));
  assert.deepEqual(missing, [], `declare in app.json backend.sharedServices: ${missing.join(", ")}`);
  assert.ok(asked.has("AppMageAccountService") && asked.has("NetworkService"), "the scan finds the carry-over services");
});
