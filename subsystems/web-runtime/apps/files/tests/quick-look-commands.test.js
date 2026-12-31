// Quick Look by the Assistant: open, next and previous, copy text, close (docs/usage.md "Quick Look").
import test from "node:test";
import assert from "node:assert/strict";
import { ApplicationContract } from "../../system-ui-server/src/client/core/ApplicationContract.js";
import { mountComponentCapabilities } from "../../system-ui-server/src/client/core/ComponentCapabilities.js";
import { QuickLook } from "../src/client/components/QuickLook.js";

/** The card as the overlay draws it: only the parts the commands touch. */
function look({ read = { success: true, lineCount: 2, text: "Total\n12.50" }, wrote = { ok: true } } = {}) {
  const calls = [], parts = new Map(), closed = [];
  const part = (selector) => parts.get(selector) || parts.set(selector, { dataset: {}, hidden: false, replaceChildren() {}, querySelector: part, focus() {} }).get(selector);
  const view = new QuickLook({ requestClose: () => closed.push(true) });
  view.element = { querySelector: part, querySelectorAll: () => [], replaceChildren() {} };
  view.preview = { container: {}, previewFile: async (item) => calls.push(["preview", item.path]), destroy() {} };
  view.renderFrame = () => {};
  view.t = (text) => text;
  view.rpc = async (method, input) => {
    calls.push([method, input]);
    if (method === "DesktopWindowRpc.openTransientSurface") { await view.activate(input); return { requestId: "r1" }; }
    if (method === "OcrRpc.recognize") return read;
    if (method === "ClipboardRpc.write") return wrote;
    return {};
  };
  const contract = new ApplicationContract({ appId: "org.appmage.Files" });
  mountComponentCapabilities(view, contract);
  const run = (id, input = {}) => contract.execute(`files.quicklook.${id}`, input);
  return { view, run, calls, closed, part };
}
const paths = ["/home/u/bill.png", "/home/u/notes.txt"];

test("open shows the asked file, next and previous go round, close puts it away", async () => {
  const saved = globalThis.window; globalThis.window = { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} };
  try {
    const { view, run, closed } = look();
    const opened = await run("open", { paths, index: 1 });
    assert.deepEqual([opened.result.path, opened.verification.passed], [paths[1], true]);
    assert.deepEqual([(await run("go", { direction: "next" })).result.index, (await run("go", { direction: "previous" })).result.index], [0, 1]);
    assert.equal((await run("go", { index: 0 })).verification.passed, true);
    const away = await run("close");
    assert.deepEqual([away.verification.passed, view.snapshot().open, closed.length], [true, false, 1]);
    assert.equal((await run("close")).result.alreadyClosed, true);
    await assert.rejects(run("go", { direction: "next" }), { code: "CONTROL_NOT_ACTIONABLE" });
    await assert.rejects(run("open", { paths: ["notes.txt"] }), { code: "INVALID_INPUT" });
  } finally { globalThis.window = saved; }
});

test("copy text reads the shown picture and says so only when the clipboard has it", async () => {
  const saved = globalThis.window; globalThis.window = { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} };
  try {
    const good = look();
    await good.run("open", { paths });
    const copied = await good.run("text.copy");
    assert.deepEqual([copied.verification.passed, copied.result.lines, copied.result.text], [true, 2, "Total\n12.50"]);
    assert.deepEqual(good.calls.at(-1), ["ClipboardRpc.write", { text: "Total\n12.50" }]);
    await good.run("go", { index: 1 });
    await assert.rejects(good.run("text.copy"), { code: "CONTROL_NOT_ACTIONABLE" }, "a text file has no picture to read");

    const refused = look({ wrote: { ok: false } });
    await refused.run("open", { paths });
    await assert.rejects(refused.run("text.copy"), { code: "CLIPBOARD_FAILED" });
    const empty = look({ read: { success: true, empty: true } });
    await empty.run("open", { paths });
    assert.deepEqual((await empty.run("text.copy")).result, { empty: true, lines: 0 });
    assert.equal(empty.calls.some(([method]) => method === "ClipboardRpc.write"), false);
  } finally { globalThis.window = saved; }
});
