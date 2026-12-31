// Settings › Printers: adding and removing a printer ask an administrator and carry the approval; choosing one's
// own default doesn't. Someone who can't approve reads who can, and has no control that can't work.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";

ownGlobals({ window: {}, FormData: class { constructor(form) { this.form = form; } get(name) { return this.form[name] ?? null; } } });
const { default: PrintersPanel } = await import("../src/client/components/panels/PrintersPanel.js");

async function open({ administrator = true, answer = "ELEV", fails = false, sure = true } = {}) {
  const calls = [], handlers = {}, said = [];
  const shell = {
    elevationToken: null, t: (s) => s, escapeHtml: (s) => String(s), log: { warn() {} },
    confirmDialog: async () => sure, alertDialog: async (text) => { said.push(text); },
    async ensureElevated() { calls.push(["asked"]); if (!answer) throw new Error("not granted"); return answer; },
    async rpc(method, params, options) {
      if (method === "OSElevationRpc.getStatus") return { canAttemptElevation: administrator };
      if (method === "SystemRpc.getPrinters") return [{ name: "Office", state: "idle" }];
      if (method === "SystemRpc.discoverPrinters") return [];
      calls.push([method, options?.elevationToken || null]);
      if (fails) throw new Error("lpadmin: Bad device-uri");
      return { success: true };
    },
  };
  const on = (name, dataset = {}) => ({ dataset, addEventListener: (_event, run) => { handlers[name] = run; } });
  const container = { innerHTML: "",
    querySelector: (selector) => ({ "[data-add-printer]": on("add") })[selector] || null,
    querySelectorAll: (selector) => {
      const name = { "[data-remove-printer]": "remove", "[data-default-printer]": "default" }[selector];
      return name && container.innerHTML.includes(`data-${name}-printer="Office"`) ? [on(name, { [`${name}Printer`]: "Office" })] : [];
    } };
  const panel = new PrintersPanel();
  await panel.render(shell, container);
  await panel.bindEvents(shell, container);
  return { calls, handlers, said, html: container.innerHTML };
}
const submit = { preventDefault() {}, currentTarget: { name: "Office", uri: "ipp://p/ipp" } };

test("adding and removing a printer ask an administrator and carry the approval", async () => {
  const { calls, handlers } = await open();
  await handlers.add(submit);
  await handlers.remove();
  assert.deepEqual(calls, [["asked"], ["SystemRpc.addPrinter", "ELEV"], ["asked"], ["SystemRpc.removePrinter", "ELEV"]]);
});

test("without the approval nothing is sent", async () => {
  const { calls, handlers } = await open({ answer: null });
  await handlers.add(submit);
  assert.deepEqual(calls, [["asked"]]);
});

test("one's own default printer asks nobody", async () => {
  const { calls, handlers } = await open({ administrator: false });
  await handlers.default();
  assert.deepEqual(calls, [["SystemRpc.setDefaultPrinter", null]]);
});

test("someone who can't approve reads who can", async () => {
  const { html, handlers } = await open({ administrator: false });
  assert.equal(handlers.remove, undefined);
  assert.match(html, /An administrator must unlock Settings to change this\./);
  assert.match(html, /data-add-printer style="display: none/);
});

test("a printer is removed only after a yes", async () => {
  const { calls, handlers } = await open({ sure: false });
  await handlers.remove();
  assert.deepEqual(calls, []);
});

test("a printer that can't be added is said in words", async () => {
  const { said, handlers } = await open({ fails: true });
  await handlers.add(submit);
  await handlers.remove();
  assert.match(said[0], /^The printer was not added\./);
  assert.match(said[1], /^\{name\} was not removed\./);
});
