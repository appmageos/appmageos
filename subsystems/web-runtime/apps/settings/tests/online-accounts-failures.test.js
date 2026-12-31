// Settings > Online Accounts tells what did not work, in its own words, and a sign-in that is left ends.
// Spec: settings-app.md, "Online Accounts: what a button answers".
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";
import { countingShell, fakeContainer } from "./helpers/panel-harness.js";

let page = fakeContainer();
ownGlobals({ window: { addEventListener() {}, removeEventListener() {} }, document: { querySelector: (sel) => (sel.includes("data-testid") ? null : page.querySelector(sel)) } });
const { default: OnlineAccountsPanel } = await import("../src/client/components/panels/OnlineAccountsPanel.js");
OnlineAccountsPanel.CLI_POLL_MS = 2;
const pause = (ms = 60) => new Promise((done) => setTimeout(done, ms));
const RAW = "ECONNRESET words of the machine";

/** `answers`: method (without its service) to a value, a function, or an Error. */
function open(answers = {}) {
  page = fakeContainer();
  const calls = [], told = [], listeners = new Map(), forms = [];
  const socket = { on: (name, fn) => listeners.set(name, [...(listeners.get(name) || []), fn]), off: (name, fn) => listeners.set(name, (listeners.get(name) || []).filter((x) => x !== fn)) };
  const shell = countingShell({ appClient: { socket }, alertDialog: async (words, { title }) => { told.push([title, words]); },
    t: (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => values[name] ?? ""),
    rpc: async (method, params) => {
      const name = method.split(".")[1]; calls.push([name, params]);
      const answer = typeof answers[name] === "function" ? await answers[name](params) : answers[name];
      if (answer instanceof Error) throw answer;
      return answer ?? {};
    } });
  const panel = Object.assign(new OnlineAccountsPanel(), { shell, container: page, drawn: 0 });
  panel.render = async () => { panel.drawn += 1; };
  return { panel, shell, calls, told, forms, made: (name) => calls.filter(([n]) => n === name).map(([, params]) => params),
    count: () => [...listeners.values()].flat().length, emit: async (name, data) => { for (const fn of listeners.get(name) || []) await fn(data); },
    press: (selector) => { const el = page.querySelector(selector); return el.fire("click", { currentTarget: el }); } };
}

test("a failed Pause and Resume are told, without the raw error", async () => {
  for (const [paused, title] of [["false", "Account not paused"], ["true", "Account not resumed"]]) {
    const p = open({ pauseAccount: new Error(RAW), resumeAccount: new Error(RAW) });
    page.querySelector(".btn-toggle-pause").dataset.paused = paused;
    p.panel._bindEvents(page);
    await p.press(".btn-toggle-pause");
    assert.deepEqual(p.told.map(([t]) => t), [title]);
    assert.doesNotMatch(p.told[0][1], /ECONNRESET/u);
    assert.equal(p.panel.drawn, 1);
  }
});

test("Sync says what became of it, and never that it worked when it did not", async () => {
  const press = async (answer) => { const p = open({ syncNow: answer }); p.panel._bindEvents(page); await p.press(".btn-sync-account"); return [p.told, p.shell.statuses]; };
  assert.deepEqual(await press({ success: true, services: { mail: "done" } }), [[], [{ text: "Account synced.", type: "success" }]]);
  assert.deepEqual((await press({ success: true, status: "running" }))[1].map((s) => s.type), ["info"]);
  for (const [answer, words] of [
    [new Error(RAW), /couldn't be synced/u], [{ success: false, reason: "offline" }, /You're offline/u], [{ success: false, reason: "network-sign-in" }, /sign in first/u],
    [{ success: false, reason: "paused" }, /is paused/u], [{ success: false, reason: "nothing" }, /nothing to sync/u],
    [{ success: false, reason: "failed", services: { mail: "failed", contacts: "done", calendar: "failed" } }, /Mail, Calendar\./u],
  ]) {
    const [told, statuses] = await press(answer);
    assert.equal(told[0]?.[0], "Account not synced"); assert.match(told[0][1], words); assert.doesNotMatch(told[0][1], /ECONNRESET/u);
    assert.deepEqual(statuses, []);
  }
});

const google = { id: "google", name: "Google", icon: "bi", authSpec: { type: "oauth2" } };
const waitingFor = (p) => { p.panel._renderProviderSetupForm = (provider) => p.forms.push(provider.id); p.panel._renderOAuthWaitingView(google, { state: "s", authUrl: "https://example.test" }); };

test("leaving a browser sign-in cancels it, however it is left, and nothing goes on listening", async () => {
  for (const leave of [(p) => p.press(".btn-cancel-setup"), (p) => p.panel._closeModal(), (p) => p.panel._openAddAccountModal(), (p) => p.panel.destroy()]) {
    const p = open(); waitingFor(p);
    assert.equal(p.count(), 2);
    await leave(p);
    assert.deepEqual(p.made("cancelOAuthFlow"), [{ state: "s" }]);
    assert.equal(p.count(), 0);
  }
});

test("an approval that a sign-in may need is said before it, while it waits, and when access was refused", async () => {
  const note = "Ask the administrator <first>.", asks = { id: "microsoft", name: "Microsoft", icon: "bi", authSpec: { type: "oauth2" }, signInNote: note };
  const shown = () => page.querySelector("#oa-modal-body").innerHTML;
  for (const [code, said] of [["denied", true], ["expired", true], ["failed", false], ["offline", false]]) {
    const p = open();
    p.panel._renderProviderSetupForm(asks);
    assert.match(shown(), /Ask the administrator &lt;first&gt;\./u);
    p.panel._renderProviderSetupForm = (provider) => p.forms.push(provider.id);
    p.panel._renderOAuthWaitingView(asks, { state: "s", authUrl: "https://example.test" });
    assert.match(shown(), /Ask the administrator &lt;first&gt;\./u);
    await p.emit("account:oauth-failed", { state: "s", code });
    assert.equal(p.told[0][1].endsWith(` ${note}`), said, code);
  }
  const p = open();
  p.panel._renderProviderSetupForm(google);
  assert.doesNotMatch(shown(), /oa-sign-in-note/u);
});

test("a browser sign-in that is left while it starts is cancelled too", async () => {
  let start;
  const p = open({ startOAuthFlow: () => new Promise((resolve) => { start = () => resolve({ state: "s", authUrl: "https://example.test" }); }) });
  p.panel._renderProviderSetupForm(google);
  const pressed = p.press("#btn-trigger-oauth");
  await pause(5);
  p.panel._closeModal();
  start(); await pressed;
  assert.deepEqual(p.made("cancelOAuthFlow"), [{ state: "s" }]);
  assert.deepEqual(p.made("openUrl"), [], "no page opens for it");
});

test("a browser sign-in that ended without an account says why and starts anew from the form", async () => {
  for (const [code, words] of [["expired", /took too long/u], ["denied", /refused/u], ["portal-unreachable", /didn't answer/u], ["failed", /didn't finish/u]]) {
    const p = open(); waitingFor(p);
    await p.emit("account:oauth-failed", { state: "another", code });
    assert.deepEqual(p.told, [], "another sign-in's end");
    await p.emit("account:oauth-failed", { state: "s", code });
    assert.equal(p.told.length, 1); assert.match(p.told[0][1], words);
    assert.deepEqual([p.forms, p.made("cancelOAuthFlow"), p.count()], [["google"], [], 0]);
  }
  const p = open({ completeOAuthFlow: Object.assign(new Error(RAW), { code: "failed" }) }); waitingFor(p);
  page.querySelector("#oauth-code-input").value = "abc";
  await p.press("#btn-submit-oauth-code");
  assert.equal(p.told.length, 1); assert.doesNotMatch(p.told[0][1], /ECONNRESET/u);
  assert.deepEqual(p.forms, ["google"], "the used-up sign-in is not offered again");
});

async function cli(answers) {
  const p = open({ checkCliAppStatus: { installed: true }, startCliOnboarding: { onboardingId: "o" }, checkCliOnboarding: { status: "authenticating" }, ...answers });
  await p.panel._renderCliOnboardingSetup({ id: "claude-code", name: "Claude Code", icon: "bi" }, {}, page.querySelector("#oa-modal-body"));
  return p;
}

test("a CLI sign-in ends: too late, unreachable, or not added", async () => {
  for (const [answers, words] of [
    [{ checkCliOnboarding: { status: "expired" } }, /took too long/u],
    [{ checkCliOnboarding: new Error(RAW) }, /didn't finish/u],
    [{ checkCliOnboarding: { status: "ready" }, completeCliOnboarding: new Error(RAW) }, /didn't finish/u],
  ]) {
    const p = await cli(answers);
    await p.press("#btn-start-cli-auth");
    await pause();
    assert.equal(p.told.length, 1); assert.match(p.told[0][1], words); assert.doesNotMatch(p.told[0][1], /ECONNRESET/u);
    assert.deepEqual(p.made("cancelCliOnboarding"), [{ onboardingId: "o" }]);
    assert.match(page.querySelector("#oa-cli-content").innerHTML, /btn-start-cli-auth/u, "the form is back");
    const asked = p.calls.length; await pause(20); assert.equal(p.calls.length, asked, "and nothing goes on asking");
  }
});

test("a CLI sign-in that is left is cancelled, also before it has started", async () => {
  const p = await cli({});
  await p.press("#btn-start-cli-auth"); await pause(10);
  p.panel._closeModal();
  const asked = p.made("checkCliOnboarding").length; await pause(20);
  assert.equal(p.made("checkCliOnboarding").length, asked);
  assert.deepEqual(p.made("cancelCliOnboarding"), [{ onboardingId: "o" }]);

  let start;
  const early = await cli({ startCliOnboarding: () => new Promise((resolve) => { start = () => resolve({ onboardingId: "late" }); }) });
  await early.press("#btn-start-cli-auth"); await pause(5);
  await early.press("#btn-abort-cli-auth");
  start(); await pause(20);
  assert.deepEqual(early.made("cancelCliOnboarding"), [{ onboardingId: "late" }]);
  assert.deepEqual(early.made("checkCliOnboarding"), []);
});

test("WhatsApp: a failed start is told in plain words with a way to try again, and closing stops listening", async () => {
  const p = open({ startWhatsAppPairing: new Error(RAW) });
  const before = p.count();
  p.panel._renderProviderSetupForm({ id: "whatsapp", name: "WhatsApp", icon: "bi", authSpec: { type: "qr_pairing" } });
  await pause(5);
  const status = page.querySelector("#oa-qr-status");
  assert.match(status.innerHTML, /couldn(&#39;|')t be reached/u); assert.doesNotMatch(status.innerHTML, /ECONNRESET/u);
  await p.press("[data-oa-pair-again]");
  assert.equal(p.made("startWhatsAppPairing").length, 2);
  assert.ok(p.count() > before);
  p.panel._closeModal();
  assert.equal(p.count(), before);
});

test("the sign-in page of the network that does not open is told", async () => {
  const p = open({ openNetworkSignIn: new Error(RAW) });
  p.panel._bindNetworkNote();
  await p.press("[data-oa-network-sign-in]"); await pause(5);
  assert.match(p.told[0]?.[1] || "", /couldn't be opened/u);
});

test("a caller ID in the wrong form is named, and nothing is sent", async () => {
  const p = open();
  p.panel._openAccountConfigModal({ id: "s", providerId: "sip-voip", label: "Work", config: {}, services: {} });
  page.querySelector("#cfg-sip-caller-id-number").value = "0123";
  await p.press(".btn-save-config");
  assert.match(p.told[0]?.[1] || "", /with \+ and the country code/u);
  assert.deepEqual(p.made("updateAccount"), []);
});

test("a tool that could not be looked for is not shown as missing", async () => {
  const p = open({ checkCliAppStatus: new Error(RAW) });
  const again = []; p.panel._openAddAccountModal = () => again.push(1);
  await p.panel._renderCliOnboardingSetup({ id: "claude-code", name: "Claude Code", icon: "bi" }, { type: "cli_session" }, page.querySelector("#oa-modal-body"));
  assert.match(p.told[0]?.[1] || "", /couldn't be checked/u);
  assert.deepEqual(again, [1]);
});
