// Spec: project/docs/architecture/specs/picture-previews.md: what a grid asks for, and when.
import test from "node:test";
import assert from "node:assert/strict";
import { PictureThumbnails } from "../src/client/core/PictureThumbnails.js";

const wait = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));
function grid({ answer = async ({ filePath }) => ({ picture: `data:${filePath}` }), decodes = () => true, ...more } = {}) {
  const asked = [], observers = [];
  class Observer { constructor(tell) { this.tell = tell; this.on = new Set(); observers.push(this); } observe(node) { this.on.add(node); this.seen?.(node); } unobserve(node) { this.on.delete(node); } disconnect() { this.on.clear(); } }
  globalThis.document = { createElement: () => ({ decode() { return decodes(this.src) ? Promise.resolve() : Promise.reject(new Error("broken")); } }) };
  const previews = new PictureThumbnails({ rpc: async (name, input) => { asked.push(input.filePath); assert.equal(name, "ThumbnailRpc.get"); return answer(input); }, Observer, pauseMs: 1, ...more });
  const holder = (item) => { const node = { dataset: {}, images: [], append(image) { this.images.push(image); } }; previews.watch(node, { mtime: 1, size: 1, name: item.path, ...item }); return node; };
  const see = (nodes, isIntersecting = true) => observers[0].tell(nodes.map((target) => ({ target, isIntersecting })));
  return { previews, asked, holder, see, observers };
}
const files = (count) => Array.from({ length: count }, (_, n) => ({ path: `/p/${n}.jpg` }));

test("only what is on screen is asked for, a few at a time; what was scrolled away before its turn is not", async () => {
  let running = 0, most = 0;
  const { asked, holder, see } = grid({ answer: async ({ filePath }) => { running += 1; most = Math.max(most, running); await wait(5); running -= 1; return { picture: filePath }; } });
  const nodes = files(2000).map(holder);
  await wait(); assert.deepEqual(asked, []);
  see(nodes.slice(0, 40)); see(nodes.slice(0, 40), false); see(nodes.slice(1000, 1040));
  await wait(200);
  assert.deepEqual(asked, files(2000).slice(1000, 1040).map(({ path }) => path));
  assert.equal(most, 4);
  assert.equal(nodes.filter((node) => node.dataset.preview).length, 40);
});

test("the icon stays for a file without a preview, a broken one and one that can't have one", async () => {
  const { asked, holder, see } = grid({ answer: async ({ filePath }) => { if (filePath.includes("gone")) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); return { picture: filePath.includes("none") ? null : filePath }; }, decodes: (src) => !src.includes("torn") });
  const nodes = ["/none.png", "/torn.png", "/gone.png", "/text.txt", "/good.png"].map((path) => holder({ path }));
  see(nodes); await wait(40);
  assert.deepEqual(nodes.map((node) => node.images.length), [0, 0, 0, 0, 1]);
  assert.ok(!asked.includes("/text.txt"));
});

test("a grid that is built anew shows known previews at once; a changed file is asked for again", async () => {
  const { previews, asked, holder, see } = grid();
  see([holder({ path: "/a.png" })]); await wait();
  previews.clear();
  assert.equal(holder({ path: "/a.png" }).images.length, 1);
  see([holder({ path: "/a.png", mtime: 2 })]); await wait();
  previews.forget("/a.png");
  see([holder({ path: "/a.png", mtime: 2 })]); await wait();
  assert.deepEqual(asked, ["/a.png", "/a.png", "/a.png"]);
});

test("a preview that comes after the grid was built anew is not put into the old place, and a busy service is asked again", async () => {
  let reason = "busy";
  const { previews, holder, see, asked } = grid({ answer: async () => { await wait(20); return reason ? { picture: null, reason } : { picture: "x" }; } });
  const before = holder({ path: "/a.png" }); see([before]); await wait(5); previews.clear(); await wait(40);
  assert.equal(before.images.length, 0);
  reason = null;
  const after = holder({ path: "/a.png" }); see([after]); await wait(60);
  assert.deepEqual([after.images.length, asked.length], [1, 2]);
});

test("when the page itself gave up waiting, the file is asked for again and its preview shown", async () => {
  let calls = 0;
  const { holder, see, asked, observers } = grid({ againMs: 5, answer: async () => { if ((calls += 1) === 1) throw Object.assign(new Error("timed out"), { code: "RPC_TIMEOUT" }); return { picture: "x" }; } });
  const node = holder({ path: "/a.png" }); observers[0].seen = (seen) => see([seen]);
  see([node]); await wait(100);
  assert.deepEqual([asked.length, node.images.length], [2, 1]);
});

test("a picture that a busy computer didn't get to is asked for again while it stays on screen, and not without end", async () => {
  let made = false;
  const { holder, see, asked, observers } = grid({ againMs: 5, answer: async ({ filePath }) => (made && filePath === "/a.png" ? { picture: "x" } : { picture: null, reason: "time" }) });
  const shown = holder({ path: "/a.png" }), away = holder({ path: "/b.png" }), never = holder({ path: "/c.png" });
  observers[0].seen = (node) => see([node], node !== away); // as a real one: it tells at once what is on screen
  see([shown, away, never]);
  while (asked.length < 3) await wait(1);
  made = true;
  while (!shown.images.length) await wait(1);
  while (asked.filter((name) => name === "/c.png").length < 4) await wait(1);
  await wait(40);
  assert.deepEqual(["/b.png", "/c.png"].map((path) => asked.filter((name) => name === path).length), [1, 4]);
});
