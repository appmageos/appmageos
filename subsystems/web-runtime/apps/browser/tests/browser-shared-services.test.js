// An undeclared service fails in the live session only, and takes the Browser's tab control with it (found 2026-12-17).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";

const root = new URL("../", import.meta.url);

test("the Browser backend declares every shared service it asks for", async () => {
  const shared = JSON.parse(await readFile(new URL("app.json", root), "utf8")).backend.sharedServices;
  const own = (await readdir(new URL("src/server/services/", root))).map((name) => name.replace(/\.js$/u, ""));
  const asked = new Set();
  for (const name of await readdir(new URL("src/server/", root), { recursive: true })) {
    if (!name.endsWith(".js")) continue;
    for (const call of (await readFile(new URL(`src/server/${name}`, root), "utf8")).matchAll(/getService\??\.?\("([A-Za-z]+)"\)/gu)) asked.add(call[1]);
  }
  assert.ok(asked.has("MemoryPressureService") && asked.has("KeyringService"), "the scan finds the calls");
  assert.deepEqual([...asked].filter((name) => !own.includes(name) && !shared.includes(name)), []);
});
