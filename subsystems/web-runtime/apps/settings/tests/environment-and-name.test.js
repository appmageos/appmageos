// Environment & PATH and Device Name: what can't be kept is said by name, a program's own text never, and nothing is "saved" that wasn't.
import { ownGlobals } from "./helpers/own-globals.js";
import test from "node:test";
import assert from "node:assert/strict";
import { countingShell, fakeContainer } from "./helpers/panel-harness.js";

ownGlobals({ window: globalThis });
const { default: EnvironmentPanel } = await import("../src/client/components/panels/EnvironmentPanel.js");
const { default: SystemIdentityPanel } = await import("../src/client/components/panels/SystemIdentityPanel.js");
const fill = (key, values = {}) => String(key).replace(/\{(\w+)\}/gu, (_all, name) => values?.[name] ?? "");
const rowOf = (values) => ({ querySelector: (selector) => ({ value: values[selector] ?? "" }) });

async function environment({ variables = [], folders = [], answer = {} }) {
  const calls = [], shell = countingShell({ t: fill, rpc: async (method, params) => { calls.push([method, params]); if (method.endsWith("getEnvironmentOverrides")) return { values: { EDITOR: "vi", PATH: "/opt/a" } }; if (answer instanceof Error) throw answer; return answer; } });
  const panel = new EnvironmentPanel(), container = fakeContainer(), one = container.querySelector;
  await panel.render(shell, container);
  container.querySelectorAll = (selector) => (selector === "[data-env-row]" ? variables.map(([name, value]) => rowOf({ "[data-env-key]": name, "[data-env-value]": value }))
    : selector === "[data-path-row]" ? folders.map((folder) => rowOf({ "[data-path-value]": folder })) : [one(selector)]);
  await panel.bindEvents(shell, container);
  await one("[data-save-env]").fire("click");
  return { calls: calls.slice(1), said: shell.statuses.at(-1), html: container.innerHTML };
}

test("the page saves all rows, and leaves out only empty ones", async () => {
  const { calls, said, html } = await environment({ variables: [["EDITOR", "vi"], ["", ""]], folders: ["~/bin", " "] });
  assert.deepEqual(calls, [["SystemRpc.saveEnvironmentOverrides", { values: { EDITOR: "vi", PATH: "~/bin" } }]]);
  assert.equal(said.type, "success");
  assert.match(html, /value="\/opt\/a"/u);
  for (const [button] of html.matchAll(/<button[^>]*>\s*<i/gu)) assert.match(button, /aria-label="[^"]+"/u);
});

test("a row that can't be kept is said by its name, and nothing is called saved", async () => {
  for (const [rows, words] of [[{ variables: [["A", "1"], ["A", "2"]] }, /twice: A/u], [{ variables: [["PATH", "/x"]] }, /own list/u],
    [{ variables: [["MY-VAR", "1"]], answer: Object.assign(new Error("raw text"), { code: "INVALID_VARIABLE_NAME", details: { names: ["MY-VAR"] } }) }, /letters, digits.*MY-VAR/u],
    [{ variables: [["A", "1"]], answer: new Error("raw text") }, /not saved/u]]) {
    const { said } = await environment(rows);
    assert.equal(said.type, "error");
    assert.match(said.text, words);
    assert.doesNotMatch(said.text, /raw text/u);
  }
});

test("a name that can't be used, or was refused, is said", async () => {
  for (const [name, answer, words, sent] of [["", {}, /1 to 63/u, 0], ["my pc", {}, /1 to 63/u, 0], ["pc-", {}, /1 to 63/u, 0], ["studio", { success: true }, /Device name changed/u, 1],
    ["studio", Object.assign(new Error("raw text"), { code: "ADMIN_REQUIRED" }), /Only an administrator/u, 1], ["studio", new Error("raw text"), /was not changed/u, 1]]) {
    const calls = [], shell = countingShell({ t: fill, rpc: async (method) => { if (method.endsWith("setHostname")) { calls.push(method); if (answer instanceof Error) throw answer; } return { hostname: "old" }; } });
    const panel = new SystemIdentityPanel(), container = fakeContainer();
    await panel.render(shell, container);
    await panel.bindEvents(shell, container);
    container.querySelector("[data-hostname]").value = name;
    await container.querySelector("[data-save-hostname]").fire("click");
    const { text, type } = shell.statuses.at(-1);
    assert.match(text, words);
    assert.doesNotMatch(text, /raw text/u);
    assert.equal(type === "success", answer.success === true && sent === 1);
    assert.equal(calls.length, sent);
  }
});
