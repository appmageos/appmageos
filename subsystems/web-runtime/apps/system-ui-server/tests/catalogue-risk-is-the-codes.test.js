// What the Assistant asks about is decided by the class in the generated catalogue. A command made "outward" in the
// code ran without a question for as long as the catalogue was not generated again, so the two are compared here,
// operation by operation; `just agent-catalogue --check` (build, sync, full tests) compares the whole file.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { extractAgentSources } from "../../../../../scripts/lib/agent-sources.mjs";

/** Every operation with what decides about its question. */
function classes({ cli, rpc, apps }) {
  const facts = ({ risk, everyday, sensitive, runsCode }) => [risk, everyday && "everyday", sensitive && "sensitive", runsCode && "runs code"].filter(Boolean).join(", ");
  return new Map([
    ...cli.commands.map((item) => [`os-cfg ${item.path}`, facts(item)]),
    ...rpc.methods.map((item) => [`rpc:${item.id}`, facts(item)]),
    ...apps.apps.flatMap((app) => app.commands.map((item) => [`app:${app.id}:${item.id}`, facts(item)])),
  ]);
}
function differences(code, catalogue) {
  return [...new Set([...code.keys(), ...catalogue.keys()])].filter((id) => code.get(id) !== catalogue.get(id))
    .map((id) => `${id}: ${code.get(id) ?? "gone"} in the code, ${catalogue.get(id) ?? "missing"} in the catalogue`);
}

test("the catalogue has the class the code states, for every command and method", async () => {
  const { sources, entries } = JSON.parse(await readFile(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url), "utf8"));
  const code = classes(await extractAgentSources({ check: true }));
  assert.ok(code.size > 1500, `${code.size} operations read`);
  assert.deepEqual(differences(code, classes(sources)), [], "run just agent-catalogue and git add what it lists");
  // An entry the Assistant looks up may be stricter than its source (by the operation's name), never weaker.
  const ORDER = ["read", "local-write", "outward", "destructive", "privileged"];
  const listed = new Map(entries.filter((item) => /^(?:rpc|app):/u.test(item.id)).map((item) => [item.id, item.risk]));
  assert.deepEqual([...code].filter(([id, facts]) => listed.has(id) && ORDER.indexOf(listed.get(id)) < ORDER.indexOf(facts.split(", ")[0])).map(([id]) => id), []);
});

test("a weaker, a missing and a left-over class are each named", () => {
  const made = (commands) => classes({ cli: { commands: [] }, rpc: { methods: [] }, apps: { apps: [{ id: "a", commands }] } });
  assert.deepEqual(differences(made([{ id: "x", risk: "outward" }, { id: "y", risk: "read" }]), made([{ id: "x", risk: "local-write" }, { id: "z", risk: "read" }])), [
    "app:a:x: outward in the code, local-write in the catalogue", "app:a:y: read in the code, missing in the catalogue", "app:a:z: gone in the code, read in the catalogue"]);
});
