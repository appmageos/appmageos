// A person's case clicks and types with a mouse and a keyboard the kernel knows; what a script does in the page is counted apart.
import test from "node:test";
import assert from "node:assert/strict";
import { LiveApp, inputOf, keyOf } from "./live-app.mjs";
import { realHands } from "./real-hands.mjs";

function app({ focused = false } = {}) {
  const asked = [], did = [];
  const live = new LiveApp({
    uid: "1000", appId: "org.appmage.Files", name: "Files",
    cli: async () => { throw new Error("not used"); },
    hands: { do: async (steps) => { did.push(...steps); }, place: async (surface, selector) => [surface, selector] },
  });
  live.look = async (surface, steps) => { asked.push(...steps.map((step) => step.action)); return steps.map((step) => (/activeElement/u.test(step.code || "") ? focused : true)); };
  live.target = { controllerInstanceId: "mine", windowInstanceId: "w" };
  return { live, asked, did };
}

test("clicks, typing and keys in the window, a dialog and the panel are the mouse's and the keyboard's", async () => {
  const { live, asked, did } = app();
  await live.person([{ action: "wait", selector: "#a" }, { action: "click", selector: "#a" }, { action: "type", selector: "#b", value: "two\nlines" }]);
  await live.overlay([{ action: "contextmenu", selector: "#c" }]);
  await live.steps("shell:panel", [{ action: "click", selector: "#d" }]);
  assert.deepEqual(did, [{ click: ["mine", "#a"] }, { click: ["mine", "#b"] }, { key: "Control+a" }, { key: "Backspace" }, { text: "two" }, { key: "Enter" }, { text: "lines" },
    { rightClick: ["shell:system_overlay", "#c"] }, { click: ["shell:panel", "#d"] }]);
  assert.deepEqual([...new Set(asked)], ["wait", "eval"], "the page is only looked at");
  assert.equal(inputOf(live.used), "real");
});

test("a key goes to what has the keyboard, else to the element after a click", async () => {
  const one = app({ focused: true }), two = app();
  for (const { live } of [one, two]) await live.person([{ action: "key", selector: "#a", key: "Enter" }]);
  assert.deepEqual(one.did, [{ key: "Enter" }]);
  assert.deepEqual(two.did, [{ click: ["mine", "#a"] }, { key: "Enter" }]);
  assert.deepEqual(keyOf({ key: "Z", ctrl: true }), { modifiers: ["Control", "Shift"], key: "z" });
  assert.equal(keyOf({ key: "MediaPlay" }), null);
});

test("what a script does in the page is told, and looking isn't", async () => {
  const { live, did } = app();
  await live.person([{ action: "eval", code: "return document.querySelector('#a').value === 'b';" }, { action: "count", selector: "#a" }]);
  assert.equal(inputOf(live.used), "none");
  for (const step of [{ action: "eval", code: "document.querySelector('#a').click();" }, { action: "eval", code: "document.querySelector('#a').value = 'b';" }, { action: "type", selector: "#a", value: "வணக்கம்" }, { action: "submit", selector: "#a" }]) {
    live.used = { real: 1, page: 0 };
    await live.person([step]);
    assert.equal(inputOf(live.used), "page", JSON.stringify(step));
  }
  live.used = { real: 0, page: 0 };
  await live.steps("another-window", [{ action: "click", selector: "#a" }]);
  assert.equal(inputOf(live.used), "page");
  assert.deepEqual(did, []);
});

test("a case keeps which input it used", async () => {
  const { live } = app();
  const real = await live.test("by hand", { job: "make", way: "person" }, () => live.person([{ action: "click", selector: "#a" }]));
  const page = await live.test("by script", { job: "make", way: "person" }, () => live.person([{ action: "submit", selector: "#a" }]));
  assert.deepEqual([real.input, page.input], ["real", "page"]);
});

test("the welcome of a new account is put away before the launcher is used", async () => {
  for (const shown of [0, 1]) {
    const { live, did } = app();
    live.look = async (surface, steps) => steps.map((step) => (step.action === "count" ? (step.selector === '[data-tour="skip"]' ? shown : 1) : true));
    await live.fromLauncher();
    assert.deepEqual(did.filter((step) => step.click).map((step) => step.click[1]).slice(0, 2), shown ? ['[data-tour="skip"]', '[data-action="launcher"]'] : ['[data-action="launcher"]', ".os-launcher-search"]);
  }
});

test("a list is opened with a click and walked with the keys; a box is clicked only when it has to change", async () => {
  const { live, did } = app();
  let chosen = false;
  const boxes = { "#on": true, "#off": false };
  live.look = async (surface, steps) => steps.map(({ code = "" }) => {
    if (code.includes("optgroup")) return { steps: -2 };
    if (code.includes("box.value ===")) { chosen = did.some((step) => step.key === "Enter"); return chosen; }
    const box = Object.keys(boxes).find((name) => code.includes(name) && code.includes(".checked"));
    return box ? boxes[box] : true;
  });
  await live.person([{ action: "select", selector: "#list", value: "b" }]);
  assert.deepEqual(did.splice(0), [{ click: ["mine", "#list"] }, { wait: 0.7 }, { key: "Up" }, { key: "Up" }, { key: "Enter" }]);
  assert.ok(chosen);
  await live.person([{ action: "check", selector: "#on" }, { action: "check", selector: "#off" }, { action: "check", selector: "#on", value: false }]);
  assert.deepEqual(did, [{ click: ["mine", "#off"] }, { click: ["mine", "#on"] }]);
  assert.equal(inputOf(live.used), "real");
});

test("a drag presses at one place and lets go at another", async () => {
  const { live, did } = app();
  live.hands.place = async (surface, selector, spot) => [selector, ...(spot || [])];
  await live.person([{ action: "drag", selector: "#paper", from: [10, 20], to: [30, 40] }, { action: "drag", selector: "#file", onto: "#folder" }]);
  assert.deepEqual(did, [{ drag: [["#paper", 10, 20], ["#paper", 30, 40]] }, { drag: [["#file"], ["#folder"]] }]);
  assert.equal(inputOf(live.used), "real");
});

test("what puts a setting back through the app runs before the app is closed, and opens it again when it is closed already", async () => {
  const { LiveApp } = await import("./live-app.mjs"), done = [];
  const app = Object.assign(Object.create(LiveApp.prototype), { appId: "a", name: "A", cases: [], cleanups: [() => done.push("files")], appUndos: [], target: null, exactTarget: true });
  app.windows = async () => []; app.openFromLauncher = async () => { done.push("opened"); app.target = {}; }; app.close = async () => { done.push("closed"); app.target = null; };
  app.whileOpen(async () => done.push("setting")); app.whileOpen(async () => done.push("later one"));
  const write = process.stdout.write; process.stdout.write = () => true;
  try { await app.finish(); } finally { process.stdout.write = write; process.exitCode = 0; }
  assert.deepEqual(done, ["opened", "later one", "setting", "closed", "files"]);
});

test("a click finds its place with the panel at the top, at the bottom, and with one on both sides", async () => {
  const screen = [1000, 1000];
  const hands = (edge, layer) => realHands({ rpc: async () => null, read: async (surface, code) => (code.includes("panelPosition") ? edge : code === "return innerHeight;" ? 50
    : { x: 100, y: 10, width: 1000, height: surface === "shell:panel" ? 50 : layer, screen }) });
  assert.deepEqual(await hands("top", 950).placeAtTop("shell:panel", "#a"), [0.1, 0.01]);
  assert.deepEqual(await hands("bottom", 950).placeAtTop("shell:panel", "#a"), [0.1, 0.96]);
  assert.deepEqual(await hands("bottom", 950).placeAtTop("desktop", "#a"), [0.1, 0.01]);
  assert.deepEqual(await hands("top", 950).placeOnOverlay("#a"), [0.1, 0.06]);
  assert.deepEqual(await hands("bottom", 950).placeOnOverlay("#a"), [0.1, 0.01]);
  assert.deepEqual(await hands("top", 900).placeOnOverlay("#a"), [0.1, 0.06], "a second panel at the bottom");
});

test("again closes the app, opens it and repeats what is marked, as after a reopening", async () => {
  const { live } = app(), order = [];
  live.close = async () => { order.push("close"); }; live.openFromLauncher = async () => { order.push("open"); };
  await live.test("One", { job: "one", way: "person", again: true }, async () => { order.push("one"); });
  await live.test("Two", { job: "two", way: "person" }, async () => { order.push("two"); });
  await live.again();
  assert.deepEqual(order, ["one", "two", "close", "open", "one"]);
  assert.deepEqual(live.cases.map(({ job, way, status }) => [job, way, status]), [["one", "person", "passed"], ["two", "person", "passed"], ["one", "reopen", "passed"]]);
});

test("what a computer lacks is not run, with the reason, and not failed", async () => {
  const { live } = app();
  await live.test("One", { job: "one", way: "person" }, async () => live.notHere("No camera here"));
  assert.deepEqual([live.cases[0].status, live.cases[0].reason, live.stopped], ["not run", "No camera here", undefined]);
});

test("an app that brings back its windows: the one in front is worked in, and all are closed", async () => {
  const opened = [{ id: 1, windowInstanceId: "back" }, { id: 2, windowInstanceId: "front", active: true }];
  const start = (restoresWindows) => {
    const asked = [], closed = []; let windows = [];
    const live = new LiveApp({ uid: "1000", appId: "org.appmage.Browser", name: "Browser", cli: async (words) => { asked.push(words.join(" ")); return { appId: "org.appmage.Browser", windowInstanceId: words.includes("--window") ? words[words.indexOf("--window") + 1] : "back" }; } });
    Object.assign(live, { restoresWindows, startsClosed: async () => {}, fromLauncher: async () => { windows = [...opened]; }, windows: async () => windows,
      rpc: async (method, { id }) => { closed.push(id); windows = windows.filter((window) => window.id !== id); } });
    return { live, asked, closed };
  };
  const browser = start(true);
  await browser.live.openFromLauncher();
  assert.equal(browser.live.target.windowInstanceId, "front");
  assert.ok(browser.asked[0].includes("--window front"), browser.asked[0]);
  await browser.live.close();
  assert.deepEqual(browser.closed, [1, 2]);
  await assert.rejects(start(false).live.openFromLauncher(), /not the only/u);
});
