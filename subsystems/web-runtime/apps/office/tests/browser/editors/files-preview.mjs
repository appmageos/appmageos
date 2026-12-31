// A PDF in the preview of Files and Quick Look, in a real browser: its pages are drawn, and nothing in it runs.
// Usage: node files-preview.mjs <page address> <devtools address> <folder for files>
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { openPage } from "./page.mjs";

const [page, devtools, folder] = process.argv.slice(2);
const { evaluate, close } = await openPage(page, devtools);
let failed = 0;
const expect = (name, actual, expected) => { try { assert.deepEqual(actual, expected); console.log(`ok   ${name}`); } catch (error) { failed += 1; console.log(`FAIL ${name}: ${error.message.slice(0, 700)}`); } };
const at = name => path.join(folder, name);

const words = "BT /F1 40 Tf 20 100 Td (Invoice) Tj ET", script = `app.alert(1); fetch('/rpc'); window.ran = 1; this.submitForm('/rpc');`;
await writeFile(at("scripted.pdf"), `%PDF-1.7
1 0 obj <</Type /Catalog /Pages 2 0 R /OpenAction 6 0 R /AA <</WC 6 0 R>> /Names <</JavaScript <</Names [(a) 6 0 R]>>>>>> endobj
2 0 obj <</Type /Pages /Kids [3 0 R] /Count 1>> endobj
3 0 obj <</Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources <</Font <</F1 5 0 R>>>> /AA <</O 6 0 R>>>> endobj
4 0 obj <</Length ${words.length}>> stream
${words}
endstream endobj
5 0 obj <</Type /Font /Subtype /Type1 /BaseFont /Helvetica>> endobj
6 0 obj <</S /JavaScript /JS (${script.replaceAll("(", "\\(").replaceAll(")", "\\)")})>> endobj
trailer <</Root 1 0 R>>
%%EOF
`);
await writeFile(at("broken.pdf"), "%PDF-1.7\nnothing else");

/** Runs in the page: previews a file and tells what is seen. */
const preview = async file => {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  if (!window.panel) {
    window.Logger ||= (await import("@appmage/app-sdk")).Logger;
    const { FilePreviewPanel } = await import("/app-packages/files/src/client/components/FilePreviewPanel.js");
    window.panel = new FilePreviewPanel({ appClient: { rpcClient: { call: async () => null, socket: { on() {}, off() {} } }, t: text => text }, app: { currentTab: { readOnly: false }, currentPath: "/" } });
    await panel.initialize();
    document.getElementById("host").replaceChildren(panel.container);
  }
  performance.clearResourceTimings();
  await panel.previewFile({ name: file.split("/").pop(), path: file, size: 1000, isDir: false });
  const host = document.getElementById("host");
  for (let tries = 0; tries < 100 && !host.querySelector(".ofm-pdf canvas, .ofm-pdf-message"); tries += 1) await sleep(100);
  await sleep(300);
  const canvas = host.querySelector(".ofm-pdf canvas"), data = canvas?.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
  let dark = 0;
  for (let index = 0; data && index < data.length; index += 4) if (data[index + 3] && data[index] < 100) dark += 1;
  return { pages: host.querySelectorAll(".ofm-pdf-page").length, words: dark > 50, frames: host.querySelectorAll("iframe, embed, object").length, ran: window.ran ?? null,
    said: host.querySelector(".ofm-pdf-message")?.textContent ?? null, asked: performance.getEntriesByType("resource").map(entry => new URL(entry.name)).filter(url => url.origin !== location.origin || url.pathname === "/rpc").length };
};

try {
  const shown = { words: true, frames: 0, ran: null, said: null, asked: 0 };
  expect("a PDF of an office program shows its pages", await evaluate(preview, at("agreement.pdf")), { pages: 2, ...shown });
  expect("a PDF with scripts shows its page and runs nothing", await evaluate(preview, at("scripted.pdf")), { pages: 1, ...shown });
  const message = said => ({ pages: 0, words: false, frames: 0, ran: null, said, asked: 0 });
  expect("a PDF with a password says so", await evaluate(preview, at("agreement-password.pdf")), message("This PDF is protected with a password and cannot be shown here."));
  expect("a damaged PDF says so", await evaluate(preview, at("broken.pdf")), message("This PDF cannot be shown. It may be damaged."));
} catch (error) { failed += 1; console.log("FAIL", error); }
finally { await close(); }
process.exit(failed ? 1 : 0);
