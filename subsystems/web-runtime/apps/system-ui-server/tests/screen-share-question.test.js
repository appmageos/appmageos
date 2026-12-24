// No program or website gets this computer's screen before the person at it said so, on a question they could see.
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { showQuestion } from "../src/server/desktop/PersonQuestion.js";
import { createScreenSharePrompter, screenShareDialog, ScreenShareQuestions } from "../src/server/helpers/os-config/ScreenShare.js";

const MONITORS = [
  { name: "eDP-1", make: "Unknown", model: "Unknown", enabled: true },
  { name: "HDMI-A-1", make: "Acme", model: "Wide 27", enabled: true },
  { name: "DP-2", enabled: false },
];
const english = (key, params = {}) => Object.entries(params).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, value), key);

function desktop(end, { monitors = MONITORS, locked = false } = {}) {
  const seen = [];
  let finish;
  const services = {
    DesktopWindowService: {
      isSessionLocked: async () => locked,
      awaitTransientResult: () => new Promise((resolve) => { finish = resolve; }),
      openTransientSurface: async (request) => {
        if (locked) throw Object.assign(new Error("locked"), { code: "SESSION_LOCKED" });
        seen.push(request);
        setTimeout(() => finish(end), 1);
        return { success: true };
      },
    },
    OSConfigurationService: { getDisplays: async () => monitors, getSettings: async () => ({ language: "en" }) },
  };
  return { seen, ask: createScreenSharePrompter({ getService: async (name) => services[name] || null }) };
}
const share = { what: "share", app: "org.example.App", program: "example" };

test("the chosen monitor is shared; every other ending is a no", async () => {
  assert.equal(await desktop({ reason: "action", action: "share-1" }).ask(share), "HDMI-A-1");
  for (const end of [
    ...["deny", "share", "share-2", "share-9", "confirm", "allow", "", null, undefined, 0].map((action) => ({ reason: "action", action })),
    ...["escape", "timeout", "outside", "replaced", undefined].map((reason) => ({ reason, action: "share-0" })), {}, null, undefined,
  ]) assert.equal(await desktop(end).ask(share), null, JSON.stringify(end));
});

test("a locked screen, no monitor and no desktop can't be asked, also when the person would draw the region", async () => {
  const yes = { reason: "action", action: "share-0" };
  for (const what of ["share", "picture", "pick"]) {
    await assert.rejects(desktop(yes, { locked: true }).ask({ ...share, what }));
    await assert.rejects(desktop(yes, { monitors: [] }).ask({ ...share, what }));
  }
  await assert.rejects(createScreenSharePrompter({ getService: async () => null })(share));
});

test("the question is the person's, says no by default and calls the name unverified", async () => {
  const d = desktop({ reason: "escape" });
  await d.ask(share);
  const { props, mustShow } = d.seen[0];
  assert.deepEqual([mustShow, props.humanOnly, props.title], [true, true, "Share your screen with org.example.App?"]);
  assert.deepEqual(props.actions.map((a) => [a.id, a.label, Boolean(a.primary)]), [["deny", "Don't share", true], ["share-0", "Share eDP-1", false], ["share-1", "Share Acme Wide 27 (HDMI-A-1)", false]]);
  assert.match(props.message, /not verified/u);
  assert.match(props.message, /program file is example/u);
});

test("a pick stays open until the person has chosen, and giving up counts as a no; a request that ends takes its question back", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "screen-share-"));
  let clock = 1000, takenBack = 0, holds = false;
  const ask = (_, signal) => holds ? new Promise((resolve) => signal.addEventListener("abort", () => { takenBack += 1; resolve(null); })) : Promise.resolve("eDP-1");
  const questions = new ScreenShareQuestions({ socketPath: path.join(dir, "question.sock"), now: () => clock, ask });
  await questions.start();
  const until = async (is) => { while (!is()) await new Promise((resolve) => setTimeout(resolve, 2)); };
  const open = (what) => new Promise((resolve, reject) => {
    const conn = net.createConnection(questions.socketPath, () => { conn.write(`${JSON.stringify({ t: "screen-request", ...share, what })}\n`); if (holds) resolve({ conn }); });
    conn.once("data", (text) => resolve({ conn, answer: JSON.parse(text) })).on("error", reject);
  });
  const code = async (what) => { const { conn, answer } = await open(what); conn.destroy(); return answer.code || answer.t; };
  try {
    const first = await open("pick");
    assert.equal(first.answer.t, "allow");
    assert.equal(await code("pick"), "ALREADY_ASKING", "a second crosshair waits for the first");
    first.conn.end("done\n");
    await until(() => !questions.asking);
    const second = await open("pick");
    assert.equal(second.answer.t, "allow", "no quiet after a finished pick");
    second.conn.destroy();
    await until(() => !questions.asking);
    assert.equal(await code("pick"), "NOT_ALLOWED", "quiet after giving up");
    clock += 6000;
    holds = true;
    const { conn } = await open("share");
    await until(() => questions.asking);
    conn.destroy();
    await until(() => !questions.asking);
    assert.equal(takenBack, 1);
  } finally {
    await questions.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a question that is taken back leaves the screen", async () => {
  const closed = [];
  let finish;
  const windows = {
    awaitTransientResult: () => new Promise((resolve) => { finish = resolve; }),
    openTransientSurface: async () => ({ success: true, generation: 7 }),
    closeTransientSurface: async (request) => { closed.push(request); finish({ reason: request.reason }); },
  };
  for (const early of [true, false]) {
    const signal = new AbortController();
    if (early) signal.abort();
    const asked = showQuestion({ getService: async () => windows }, { props: {}, deadlineMs: 5000, signal: signal.signal });
    if (!early) setTimeout(() => signal.abort(), 5);
    assert.equal((await asked).reason, "taken-back");
    assert.deepEqual([closed.at(-1).generation, closed.length], [7, early ? 1 : 2]);
  }
});

test("without a name the question says so, and a name can't fill the dialog", () => {
  const monitors = MONITORS.slice(0, 1);
  assert.equal(screenShareDialog(english, { what: "share", monitors }).title, "Share your screen with an unknown program?");
  assert.equal(screenShareDialog(english, { what: "picture", monitors }).title, "Let an unknown program take a picture of your screen?");
  for (const program of ["WebKitWebProcess", "xdg-dbus-proxy"]) assert.equal(screenShareDialog(english, { what: "share", program, monitors }).title, "Share your screen with a website or web app?");
  const long = screenShareDialog(english, { what: "share", app: `A\n\u202e${"x".repeat(500)}`, monitors });
  assert.ok(long.title.length < 100 && !/[\n\u202e]/u.test(long.title));
  assert.deepEqual(long.actions.map((a) => a.label), ["Don't share", "Share"]);
});

test("over the socket: one question at a time, quiet after a no, and only a monitor's name is a yes", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "screen-share-"));
  const socketPath = path.join(dir, "private", "question.sock");
  let clock = 1000, answer = () => "eDP-1";
  const questions = new ScreenShareQuestions({ socketPath, now: () => clock, ask: async () => answer() });
  await questions.start();
  const request = (line = JSON.stringify({ t: "screen-request", ...share })) => new Promise((resolve, reject) => {
    const conn = net.createConnection(socketPath, () => conn.write(`${line}\n`));
    let text = "";
    conn.on("data", (chunk) => { text += chunk; }).on("end", () => resolve(JSON.parse(text))).on("error", reject);
  });
  try {
    assert.equal((await stat(path.dirname(socketPath))).mode & 0o777, 0o700);
    assert.equal((await stat(socketPath)).mode & 0o777, 0o600);
    assert.deepEqual(await request(), { t: "allow", monitor: "eDP-1" });
    for (const bad of ["{", "null", '{"t":"screen-request"}', '{"t":"screen-request","what":"all"}']) assert.equal((await request(bad)).code, "BAD_REQUEST");
    let release;
    answer = () => new Promise((resolve) => { release = resolve; });
    const first = request();
    while (!release) await new Promise((resolve) => setTimeout(resolve, 2));
    assert.equal((await request()).code, "ALREADY_ASKING");
    release(null);
    assert.equal((await first).code, "NOT_ALLOWED");
    answer = () => "eDP-1";
    assert.equal((await request()).code, "NOT_ALLOWED", "quiet");
    clock += 6000;
    for (const wrong of [true, 1, {}, "", undefined]) { answer = () => wrong; assert.equal((await request()).t, "deny"); clock += 6000; }
    answer = () => { throw new Error("no overlay"); };
    assert.equal((await request()).code, "COULD_NOT_ASK");
    answer = () => "eDP-1";
    assert.equal((await request()).t, "allow", "a question nobody saw is no refusal");
  } finally {
    await questions.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
