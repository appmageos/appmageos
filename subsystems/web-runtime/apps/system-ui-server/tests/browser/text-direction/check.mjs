// See run.sh. Reads the order of the letters on screen, not the text.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";

const at = process.argv.indexOf("--root");
const ROOT = at > 0 ? path.resolve(process.argv[at + 1]) : path.resolve(import.meta.dirname, "../../../../../../..");
const WEB = path.join(ROOT, "subsystems/web-runtime"), CLIENT = path.join(WEB, "apps/system-ui-server/src/client"), EDITOR = path.join(WEB, "apps/text-editor/src/client");
const PAGE = `<!DOCTYPE html><html dir="rtl"><head><meta charset="utf-8"><link rel="stylesheet" href="/assets/framework-base.css">
<script type="importmap">{"imports":{"@appmage/app-sdk/component":"/core/TextDirection.js"}}</script><script src="/editor/vendor/codemirror.js"></script></head>
<body style="font:16px monospace;margin:20px"><style>body > *{inline-size:400px} input,textarea{font:16px monospace;display:block} p{margin:4px 0}</style>
<div id="list"></div><div id="start" style="text-align:start">- start</div><div id="center" style="text-align:center">5 files</div>
<div id="several"><b>a</b> - milk</div><div id="own" class="os-own-text" style="white-space:pre-wrap">- milk
مرحبا.</div>
<input id="text" value="- milk"><input id="arabic" value="مرحبا."><input id="phone" value="+1 202 555 0123"><textarea id="area">- milk</textarea>
<div id="rich" contenteditable="true"><p id="rich-p">- milk</p><ul><li><p id="rich-li">- milk</p></li></ul></div><pre id="pre">- a = b;</pre>
<div id="prose" style="block-size:150px"></div><div id="code" style="block-size:80px"></div>
<script type="module">
  const m = await import("/core/TextDirection.js").catch(() => null); m?.installTextDirection(window);
  const { EditorState, EditorView, highlightActiveLine, drawSelection, keymap, defaultKeymap } = window.CodeMirror;
  const l = await import("/editor/LineDirection.js").catch(() => null);
  const make = (id, doc, prose) => { const active = highlightActiveLine(), parent = document.getElementById(id); if (!prose && l) parent.dir = "ltr";
    return new EditorView({ parent, state: EditorState.create({ doc, extensions: [active, drawSelection(), keymap.of(defaultKeymap), ...(prose && l ? [l.lineDirections(EditorView, active)] : [])] }) }); };
  window.prose = make("prose", "- milk\\nمرحبا.\\n\\n+1 202 555 0123\\nFriday.", true); window.code = make("code", "a = [1]; // مرحبا", false);
  window.ready = true;
</script></body></html>`;
const server = createServer(async (request, response) => {
  const { pathname } = new URL(request.url, "http://localhost");
  if (pathname === "/") return response.setHeader("content-type", "text/html").end(PAGE);
  try { const body = await readFile(pathname.startsWith("/editor/") ? path.join(EDITOR, pathname.slice(8)) : path.join(CLIENT, pathname)); response.setHeader("content-type", pathname.endsWith(".css") ? "text/css" : "text/javascript").end(body); } catch { response.writeHead(404).end(); }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const { webkit } = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const browser = await webkit.launch(), page = await browser.newPage({ viewport: { width: 700, height: 900 } });
page.on("pageerror", (error) => process.stderr.write(`page: ${error.message}\n`));
await page.goto(`http://127.0.0.1:${server.address().port}/`);
await page.waitForFunction(() => window.ready);
const frames = () => page.evaluate(() => new Promise((r) => { requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))); }));
await frames();
/** The text as it is seen from left to right, and the side it is on. */
const seen = (selector, line = 0) => page.evaluate(([s, n]) => {
  const el = document.querySelector(s), doc = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), signs = [];
  while (doc.nextNode()) for (let i = 0; i < doc.currentNode.data.length; i++) { const r = document.createRange(); r.setStart(doc.currentNode, i); r.setEnd(doc.currentNode, i + 1); const b = [...r.getClientRects()].findLast((x) => x.width); if (b && doc.currentNode.data[i] !== "\n") signs.push([Math.round(b.top), b.left, b.right, doc.currentNode.data[i]]); }
  const top = [...new Set(signs.map((x) => x[0]))].sort((a, b) => a - b)[n], row = signs.filter((x) => x[0] === top).sort((a, b) => a[1] - b[1]), box = el.getBoundingClientRect();
  return [row.map((x) => x[3]).join(""), row[0][1] - box.left < box.right - row.at(-1)[2] - 5 ? "left" : box.right - row.at(-1)[2] < row[0][1] - box.left - 5 ? "right" : "middle"];
}, [selector, line]);
/** For a field: the letter that is at its left edge. */
const leftmost = async (id) => { const b = await page.locator(`#${id}`).boundingBox(); await page.mouse.click(b.x + 6, b.y + 10); return page.evaluate((i) => document.getElementById(i).selectionStart, id); };
const failures = [];
const same = (name, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); if (!ok) failures.push(name); process.stdout.write(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : `: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`}\n`); };

await page.evaluate(() => { document.getElementById("list").innerHTML = ["- milk", "/home/user/", "+1 202 555 0123", "5 files", "report (1)", "10 - 5", "مرحبا.", "Friday."].map((t, i) => `<p id="t${i}">${t}</p>`).join(""); });
await frames();
for (const [i, want] of ["- milk", "/home/user/", "+1 202 555 0123", "5 files", "report (1)", "5 - 10", ".ابحرم", "Friday."].entries()) same(`in a list: ${want}`, await seen(`#t${i}`), [want, "right"]);
await page.evaluate(() => { document.getElementById("t6").firstChild.data = "changed!"; document.getElementById("t0").textContent = "مرحبا!"; }); await frames();
same("a text that changes", [await seen("#t6"), await seen("#t0")], [["changed!", "right"], ["!ابحرم", "right"]]);
same("a style that says start", await seen("#start"), ["- start", "right"]);
same("a text in the middle stays there", await seen("#center"), ["5 files", "middle"]);
same("a message: each paragraph by itself", [await seen("#own"), await seen("#own", 1)], [["- milk", "left"], [".ابحرم", "right"]]);
same("a field: a left-to-right text", await leftmost("text"), 0 || (await page.evaluate(() => document.getElementById("text").value.length)));
same("an editor's paragraph and list", [(await seen("#rich-p"))[0], await seen("#rich-li")], ["- milk", ["- milk", "right"]]);
same("code", await seen("#pre"), ["- a = b;", "left"]);
const line = (n) => `#prose .cm-line:nth-child(${n})`;
same("Text Editor: each line", [await seen(line(1)), await seen(line(2)), await seen(line(4)), await seen(line(5))], [["- milk", "left"], [".ابحرم", "right"], ["+1 202 555 0123", "left"], ["Friday.", "left"]]);
same("Text Editor: code", await seen("#code .cm-line"), ["a = [1]; // ابحرم", "left"]);
const caret = async (key, from) => { await page.evaluate((f) => { window.prose.focus(); window.prose.dispatch({ selection: { anchor: f } }); }, from); await page.keyboard.press(key); return page.evaluate(() => window.prose.state.selection.main.head); };
same("Text Editor: the arrow moves the way it points", [await caret("ArrowRight", 0), await caret("ArrowLeft", 7), await caret("ArrowRight", 8)], [1, 8, 7]);
await page.evaluate(() => window.prose.dispatch({ changes: { from: 0, to: 6, insert: "أهلا." } })); await frames();
same("Text Editor: a line that changes", await seen(line(1)), [".الهأ", "right"]);
await page.evaluate(() => { document.documentElement.dir = "ltr"; }); await frames();
same("in a left-to-right language nothing is moved", [await seen("#t3"), await seen("#t1")], [["5 files", "left"], ["/home/user/", "left"]]);
await browser.close(); server.close();
process.exit(failures.length ? 1 : 0);
