// Both paths for every engine capability (UI spec §0 items 5-6, §4.10): each StudioRpc mutation is reached
// from Studio's own client, or listed in tests/parity-gaps.json with the phase that brings its manual control.
// The ledger may only shrink, and a click handler in Studio's own files either runs a command or is listed.
import { describe, test, expect } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { agentSource } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

const APP = path.resolve(import.meta.dir, "..");
const ledger = JSON.parse(await readFile(path.join(APP, "tests", "parity-gaps.json"), "utf8"));

async function clientSource() {
  const dir = path.join(APP, "src", "client");
  const files = (await readdir(dir, { recursive: true })).filter(f => f.endsWith(".js")).sort();
  return Promise.all(files.map(async f => ({ file: `src/client/${f}`, text: await readFile(path.join(dir, f), "utf8") })));
}

describe("Studio parity ledger", async () => {
  const rpc = await agentSource("rpc");
  const mutations = new Set(rpc.methods.filter(m => m.class === "StudioRpc" && m.risk !== "read").map(m => m.method));
  const sources = await clientSource();
  const reached = new Set(sources.flatMap(s => [...s.text.matchAll(/StudioRpc\.(\w+)/g)].map(m => m[1])));

  test("every StudioRpc mutation is reached from Studio or listed with its phase", () => {
    const listed = new Set(ledger.gaps.map(g => g.method));
    const missing = [...mutations].filter(m => !reached.has(m) && !listed.has(m));
    expect(missing).toEqual([]);
  });

  test("the ledger only shrinks: no entry is already reached, unknown or listed twice; each names its phase and control", () => {
    const methods = ledger.gaps.map(g => g.method);
    expect(methods.filter(m => reached.has(m))).toEqual([]);
    expect(methods.filter(m => !mutations.has(m))).toEqual([]);
    expect(new Set(methods).size).toBe(methods.length);
    for (const gap of ledger.gaps) {
      expect([1, 2, 3, 4, 5]).toContain(gap.phase);
      expect(gap.control.length).toBeGreaterThan(3);
      expect(gap.since).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  test("a click handler in Studio's own files runs a command, or is listed as UI-only with why", () => {
    const own = sources.filter(s => /^src\/client\/(components|tabs)\//.test(s.file));
    const counted = Object.fromEntries(own.map(s => [s.file, (s.text.match(/addEventListener\("click"/g) || []).length]).filter(([, n]) => n > 0));
    const allowed = Object.fromEntries(ledger.uiOnly.map(u => [u.file, u.count]));
    expect(counted).toEqual(allowed);
    for (const u of ledger.uiOnly) expect(u.why.length).toBeGreaterThan(10);
  });
});
