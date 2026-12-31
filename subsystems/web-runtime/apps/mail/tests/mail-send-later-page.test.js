// The menu beside Send (docs/usage.md W17): which times it offers, and what goes to the service.
import test from "node:test";
import assert from "node:assert/strict";
import { ScreenElement } from "./helpers/composer-screen.js";
import { SNOOZE, bindSendLater, longTime, suggestedTimes } from "../src/client/sendLater.js";
import { bindComposerMenu, shiftInto } from "../src/client/composerMenu.js";
import { bindMoveMenu } from "../src/client/MailFolders.js";
import { outboxCard } from "../src/client/components/MailMessageList.js";

const labels = (now) => suggestedTimes(now).map((t) => t.label);

test("only times still ahead are offered, Monday only when it is not tomorrow", () => {
  assert.deepEqual(labels(new Date(2031, 0, 8, 10)), ["Later today", "Tomorrow morning", "Tomorrow afternoon", "Monday morning"]); // a Wednesday
  assert.deepEqual(labels(new Date(2031, 0, 8, 17, 45)), ["Tomorrow morning", "Tomorrow afternoon", "Monday morning"]);
  assert.deepEqual(labels(new Date(2031, 0, 12, 20)), ["Tomorrow morning", "Tomorrow afternoon"]); // a Sunday
  for (let day = 5; day < 12; day += 1) { const monday = suggestedTimes(new Date(2031, 0, day, 10)).find((t) => t.label === "Monday morning"); if (monday) assert.equal(monday.at.getDay(), 1); }
});

async function menuAt(now) {
  const former = globalThis.document, sent = [];
  globalThis.document = { addEventListener() {}, removeEventListener() {} };
  const button = new ScreenElement("button"), menu = new ScreenElement("div");
  menu.style.display = "none";
  bindSendLater(button, menu, { esc: String, now: () => now, send: (at) => sent.push(at) });
  await button.click();
  return { button, menu, sent, end: () => { globalThis.document = former; } };
}

test("a suggested time is sent as it was shown; the menu says that the computer must be on", async () => {
  const { menu, sent, end } = await menuAt(new Date(2031, 0, 8, 10));
  try {
    assert.match(menu.innerHTML, /computer has to be on/u);
    await menu.fire("click", { target: { closest: () => ({ getAttribute: () => "1" }) } });
    assert.deepEqual([sent, menu.style.display], [[new Date(2031, 0, 9, 8).toISOString()], "none"]);
  } finally { end(); }
});

test("a menu near the edge of a narrow composer moves back inside, and opening another menu closes it", async () => {
  assert.deepEqual([[180, 480], [60, 360], [-20, 280]].map(([left, right]) => shiftInto({ left, right }, { left: 16, right: 400 })), [-88, 0, 44]);
  assert.equal(shiftInto({ left: 100, right: 500 }, { left: 0, right: 300 }), -92); // wider than the room: its start shows
  const former = globalThis.document;
  globalThis.document = { addEventListener() {}, removeEventListener() {} };
  try {
    const [a, b] = [0, 1].map(() => { const button = new ScreenElement("button"), menu = new ScreenElement("div"); menu.style.display = "none"; bindComposerMenu(button, menu, { html: () => "", choose() {} }); return { button, menu }; });
    a.menu.getBoundingClientRect = () => ({ left: 180, right: 480 }); a.menu.closest = () => ({ getBoundingClientRect: () => ({ left: 16, right: 400 }) });
    await a.button.click();
    assert.deepEqual([a.menu.style.display, a.menu.style.translate], ["flex", "-88px"]);
    await b.button.click();
    assert.deepEqual([a.menu.style.display, a.button.getAttribute("aria-expanded"), b.menu.style.display], ["none", "false", "flex"]);
  } finally { globalThis.document = former; }
});

test("the menus above an open mail are seen whole: the pane beside the list cuts off what goes past its edge", async () => {
  const former = [globalThis.document, globalThis.getComputedStyle];
  globalThis.document = { addEventListener() {}, removeEventListener() {}, documentElement: { clientWidth: 1138 } };
  globalThis.getComputedStyle = (element) => ({ overflowX: element.overflowX || "visible" });
  try {
    const pane = { overflowX: "hidden", getBoundingClientRect: () => ({ left: 608, right: 1138 }), parentElement: null }, bar = { parentElement: pane };
    for (const bind of [(b, m) => bindSendLater(b, m, { esc: String, words: SNOOZE, send() {} }), (b, m) => bindMoveMenu(b, m, { esc: String, targets: () => [], move() {} })]) {
      const button = new ScreenElement("button"), menu = new ScreenElement("div"); menu.style.display = "none";
      menu.getBoundingClientRect = () => ({ left: 571, right: 871 }); menu.closest = () => null; Object.defineProperty(menu, "parentElement", { value: bar });
      bind(button, menu); await button.click();
      assert.equal(menu.style.translate, "45px");
    }
  } finally { [globalThis.document, globalThis.getComputedStyle] = former; }
});

test("an own time goes in the person's time zone; one that has passed is refused in words", async () => {
  const { menu, sent, end } = await menuAt(new Date(2031, 0, 8, 10));
  try {
    menu.querySelector("#send-later-date").value = "2031-01-08"; menu.querySelector("#send-later-time").value = "09:00";
    await menu.querySelector("#send-later-own").click();
    assert.deepEqual(sent, []);
    assert.match(menu.querySelector("#send-later-note").textContent, /still to come/u);
    menu.querySelector("#send-later-time").value = "9:75";
    await menu.querySelector("#send-later-own").click();
    assert.deepEqual([sent, /Enter a time/u.test(menu.querySelector("#send-later-note").textContent)], [[], true]);
    menu.querySelector("#send-later-time").value = "930p";
    await menu.querySelector("#send-later-own").click();
    assert.deepEqual(sent, [new Date(2031, 0, 8, 21, 30).toISOString()]);
  } finally { end(); }
});

test("the Outbox shows the time as a person reads it, and Send Now", () => {
  const time = new Date(2031, 0, 9, 8).toISOString();
  const html = outboxCard({ id: "o1", status: "waiting", reason: { code: "LATER", text: "It is sent on {time}.", values: { time } }, draft: { to: ["ada@example.test"] } });
  assert.ok(html.includes(longTime(time)) && html.includes("Send Now") && !html.includes(time));
});

test("Snooze (M16) offers the same times and says that a phone still shows the mail", async () => {
  const former = globalThis.document, chosen = [], button = new ScreenElement("button"), menu = new ScreenElement("div");
  globalThis.document = { addEventListener() {}, removeEventListener() {} };
  menu.style.display = "none";
  try {
    bindSendLater(button, menu, { esc: String, now: () => new Date(2031, 0, 8, 10), send: (at) => chosen.push(at), words: SNOOZE });
    await button.click();
    assert.ok(/Snooze Until/u.test(menu.innerHTML) && /phone still shows it/u.test(menu.innerHTML) && !/computer has to be on/u.test(menu.innerHTML));
    await menu.fire("click", { target: { closest: () => ({ getAttribute: () => "1" }) } });
    assert.deepEqual(chosen, [new Date(2031, 0, 9, 8).toISOString()]);
  } finally { globalThis.document = former; }
});
