// Client command schemas are validated by the shared ApplicationContract,
// which supports a fixed keyword set; an unsupported keyword makes the whole
// Studio component fail to mount (seen live: `minLength` left the window
// empty). Walk every schema structurally and compare with the contract's list.
import { test, expect } from "bun:test";
import { readFile } from "node:fs/promises";
import * as schemas from "../src/client/studio-schemas.js";

function keywords(schema, out = new Set()) {
  for (const [key, value] of Object.entries(schema)) {
    out.add(key);
    if (key === "properties") for (const child of Object.values(value)) keywords(child, out);
    else if (key === "items" && value && typeof value === "object") keywords(value, out);
  }
  return out;
}

test("Studio client schemas use only keywords ApplicationContract supports", async () => {
  const contract = await readFile(new URL("../../system-ui-server/src/client/core/ApplicationContract.js", import.meta.url), "utf8");
  const list = /const OPERATIONS = new Set\(\[([^\]]+)\]\)/.exec(contract);
  expect(list).not.toBeNull();
  const supported = new Set([...list[1].matchAll(/"([A-Za-z]+)"/g)].map(m => m[1]));
  const used = new Set();
  for (const schema of Object.values(schemas)) keywords(schema, used);
  expect([...used].filter(k => !supported.has(k))).toEqual([]);
});

// Seen live (STUDIO-preview): a 900 s deadline on studio.preview.open made the whole window fail to mount, because
// ApplicationContract allows a command at most 30 s. Long work runs as a job the command starts and follows.
test("every Studio command deadline is within ApplicationContract's 30 s limit", async () => {
  const source = await readFile(new URL("../src/client/components/OsStudioApp.js", import.meta.url), "utf8");
  const deadlines = [...source.matchAll(/timeoutMs:\s*([\d_]+)/g)].map(m => Number(m[1].replaceAll("_", "")));
  expect(deadlines.length).toBeGreaterThan(0);
  expect(deadlines.filter(ms => !Number.isInteger(ms) || ms < 1 || ms > 30_000)).toEqual([]);
});

// Seen live (STUDIO-preview): `studio.preview.frameState` (a capital letter) made the window fail to mount;
// ComponentCapabilities accepts lowercase letters, digits, dots and dashes only.
test("every Studio command and state id is one ComponentCapabilities accepts", async () => {
  const source = await readFile(new URL("../src/client/components/OsStudioApp.js", import.meta.url), "utf8");
  const ids = [...source.matchAll(/=\s*(?:command|state)\(\{\s*id:\s*"([^"]+)"/g)].map(m => m[1]);
  expect(ids.length).toBeGreaterThan(10);
  expect(ids.filter(id => !/^[a-z][a-z0-9.-]{1,127}$/.test(id))).toEqual([]);
});

test("every OsStudioApp command declares an input schema (a missing one stops the whole app from mounting)", async () => {
  const src = await Bun.file(new URL("../src/client/components/OsStudioApp.js", import.meta.url)).text();
  const blocks = [...src.matchAll(/= command\(\{([\s\S]*?)\n  \}, async/g)].map(m => m[1]);
  expect(blocks.length).toBeGreaterThan(10);
  const missing = blocks.filter(b => !/inputSchema:/.test(b)).map(b => b.match(/id: "([^"]+)"/)?.[1]);
  expect(missing).toEqual([]);
});

test("the catalogue names the inputs of every Studio command, so the Assistant knows what to pass", async () => {
  const { entries } = JSON.parse(await readFile(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url), "utf8"));
  const own = entries.filter(entry => entry.id.startsWith("app:org.appmage.Studio:"));
  expect(own.length).toBeGreaterThan(40);
  expect(own.filter(entry => entry.input === null).map(entry => entry.id)).toEqual([]);
});
