// On the live boot's AppMage Account step, signing in is the prominent, primary
// action (a large primary button under three short benefits); Not now is a quiet text button. Not
// now asks once, through the shared dialog, "Continue without your AppMage Account?" with only what
// is really missed (never that the account is required for AI) and that Settings can add it later:
// Sign in starts the sign-in, only the explicit Continue without goes on to Try or Install; Escape
// or closing the question keeps the person on the step and is not counted as asked. Once answered,
// going back and skipping again does not ask again. Offline the step is skipped, as before.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { OsInstallerApp } from "../src/client/components/OsInstallerApp.js";

const SIGNED_IN = { ok: true, signedIn: true, email: "person@example.invalid", name: "Test Person", pending: false };
const SIGNED_OUT = { ok: true, signedIn: false, pending: false };

/** The component with its real render, a host that records the buttons' click handlers, and the
 *  shared dialog replaced by a recorder (DesktopComponentBase.askDialog → window.AppMageDialog). */
function fixture(t, { account = SIGNED_OUT, answer = "secondary" } = {}) {
  const old = { window: globalThis.window, document: globalThis.document, location: globalThis.location };
  const style = Object.getOwnPropertyDescriptor(OsInstallerApp.prototype, "applyStyles");
  globalThis.window = Object.assign(new EventTarget(), { AppMageWindow: { control() {} } });
  globalThis.document = { removeEventListener() {}, createElement() { return {}; } };
  Object.defineProperty(globalThis, "location", { configurable: true, writable: true, value: { search: "?tab=first-run" } });
  Object.defineProperty(OsInstallerApp.prototype, "applyStyles", { configurable: true, value() {} });
  const app = new OsInstallerApp({ appClient: null });
  t.after(() => {
    try { app.destroy(); } finally {
      if (style) Object.defineProperty(OsInstallerApp.prototype, "applyStyles", style); else delete OsInstallerApp.prototype.applyStyles;
      globalThis.window = old.window; globalThis.document = old.document;
      Object.defineProperty(globalThis, "location", { configurable: true, writable: true, value: old.location });
    }
  });
  const clicks = {};
  const wired = new Set(["#installer-account-continue", "#installer-account-signin"]);
  app.workspaceHost = {
    html: "", set innerHTML(value) { this.html = value; }, contains() { return false; }, querySelectorAll() { return []; },
    querySelector(selector) {
      if (!wired.has(selector) || !this.html.includes(`id="${selector.slice(1)}"`)) return null;
      return { addEventListener(event, handler) { if (event === "click") clicks[selector] = handler; } };
    },
  };
  app._installerLoaded = true;
  app.status = { available: true };
  app.t = (key, params) => (params ? String(key).replace(/\{(\w+)\}/g, (_m, name) => String(params[name])) : key);
  app.account = account;
  const dialogs = [], calls = [];
  app.askDialog = async (message, options) => { dialogs.push({ message, options }); return typeof answer === "function" ? answer() : answer; };
  app.rpc = async (method, params) => { calls.push({ method, params }); return method === "AppMageAccountRpc.status" ? app.account : { ok: true, started: true }; };
  app.view = "account";
  app.render();
  t.after(() => clearTimeout(app._accountTimer));
  const click = async selector => { assert.ok(clicks[selector], `${selector} is wired`); await clicks[selector](); };
  return { app, dialogs, calls, click };
}

test("signed out, Sign in is the large primary button and Not now a quiet text button", t => {
  const { app } = fixture(t);
  const html = app.renderAvailable();
  const signIn = html.match(/<button[^>]*id="installer-account-signin"[^>]*>/)?.[0] || "";
  assert.match(signIn, /class="installer-button primary installer-account-signin"/, "Sign in is the primary button");
  assert.match(signIn, /aria-describedby="installer-account-signin-note"/, "the browser note is read with it");
  assert.match(html, /id="installer-account-signin-note"/);
  assert.match(html, />Sign in to your AppMage Account</);
  // Benefits first, scannable: three short lines, icons hidden from screen readers.
  assert.equal((html.match(/<li>/g) || []).length, 3);
  assert.equal((html.match(/<li><i class="bi [^"]+" aria-hidden="true"><\/i>/g) || []).length, 3);
  assert.ok(html.indexOf("installer-account-benefits") < html.indexOf('id="installer-account-signin"'));
  // No long paragraph under the step: what Not now means is said in its one question.
  assert.doesNotMatch(html, /installer-account-not-now|can(?:'|&#39;)t talk or listen/);
  const nav = app.renderNavigation();
  const notNow = nav.match(/<button[^>]*id="installer-account-continue"[^>]*>[^<]*<\/button>/)?.[0] || "";
  assert.match(notNow, /class="installer-link-button installer-quiet-forward"/);
  assert.match(notNow, />Not now</);
  assert.doesNotMatch(notNow, /primary/, "Not now is never the primary button");
  assert.match(nav, /installer-back/, "Back stays");
});

test("signed in, Continue is the primary button and there is nothing to sell", t => {
  const { app } = fixture(t, { account: SIGNED_IN });
  assert.match(app.renderAvailable(), /Signed in as person@example\.invalid/);
  assert.doesNotMatch(app.renderAvailable(), /installer-account-signin/);
  assert.match(app.renderNavigation(), /id="installer-account-continue" class="installer-button primary"[^>]*>Continue/);
});

test("Not now asks once, honestly, through the shared dialog; Continue without goes on to Try or Install", async t => {
  const { app, dialogs, click } = fixture(t, { answer: "secondary" });
  await click("#installer-account-continue");
  assert.equal(dialogs.length, 1);
  const { message, options } = dialogs[0];
  assert.equal(options.title, "Continue without your AppMage Account?");
  assert.deepEqual(options.labels, { primary: "Sign in", secondary: "Continue without" });
  // The missed things are a real list in the shared dialog (`items`, hanging
  // indent), with the "any time in Settings" line as its trailing note, not "•" lines in the message.
  assert.equal(message, "If you continue without it, you won't have:");
  assert.deepEqual(options.items, [
    "The Assistant's voice and chat, ready without setting up an AI account of your own",
    "Your settings and files following you to your other computers",
    "Your sign-in carried into AppMageOS once it's installed",
  ]);
  assert.equal(options.detail, "You can sign in, or add your own AI account, any time in Settings.");
  assert.doesNotMatch(message, /•/);
  // Rule: never as if the account were required for AI.
  assert.doesNotMatch([message, ...options.items, options.detail].join("\n"), /required|need an AppMage Account|must sign in/i);
  assert.equal(app.view, "try-or-install");
  // Back to the account step and Not now again: no second question.
  app.view = "account"; app.render();
  await click("#installer-account-continue");
  assert.equal(dialogs.length, 1, "asked only once");
  assert.equal(app.view, "try-or-install");
});

test("Sign in in the question starts the ordinary sign-in and stays on the step", async t => {
  const { app, dialogs, calls, click } = fixture(t, { answer: "primary" });
  await click("#installer-account-continue");
  assert.equal(dialogs.length, 1);
  assert.deepEqual(calls.find(c => c.method === "AppMageAccountRpc.signIn")?.params, { join: false, joinAtInstall: true });
  assert.equal(app.view, "account");
  // Having been asked, a later Not now goes straight on.
  await click("#installer-account-continue");
  assert.equal(dialogs.length, 1);
  assert.equal(app.view, "try-or-install");
});

test("Escape or closing the question keeps the person on the step and Not now asks again", async t => {
  const answers = ["dismissed", "secondary"];
  const { app, dialogs, click } = fixture(t, { answer: () => answers.shift() });
  await click("#installer-account-continue");
  assert.equal(dialogs.length, 1);
  assert.equal(app.view, "account", "a dismissal is not Continue without");
  assert.notEqual(app.accountSkipAsked, true, "a dismissal is not counted as asked");
  await click("#installer-account-continue");
  assert.equal(dialogs.length, 2, "Not now asks again");
  assert.equal(app.view, "try-or-install");
});

test("signed in, Continue never asks", async t => {
  const { app, dialogs, click } = fixture(t, { account: SIGNED_IN });
  await click("#installer-account-continue");
  assert.equal(dialogs.length, 0);
  assert.equal(app.view, "try-or-install");
});

test("a second press while the question is open does not leave the step or ask twice", async t => {
  let release;
  const { app, dialogs } = fixture(t, { answer: () => new Promise(resolve => { release = resolve; }) });
  const first = app.skipAccount();
  await app.skipAccount();
  assert.equal(dialogs.length, 1);
  assert.equal(app.view, "account");
  release("secondary");
  await first;
  assert.equal(app.view, "try-or-install");
});

test("without the dialog service the person is never trapped on the step", async t => {
  const { app } = fixture(t);
  app.askDialog = async () => { throw new Error("The AppMageOS dialog service is unavailable."); };
  await app.skipAccount();
  assert.equal(app.view, "try-or-install");
});

test("offline the account step is skipped, with no question", t => {
  const { app, dialogs } = fixture(t);
  app.view = "network";
  app.network = { online: false, refreshWifi() {}, dispose() {}, error: "", view: () => ({ phase: "offline", networks: [] }) };
  app.accountOrChoice();
  assert.equal(app.view, "try-or-install");
  assert.equal(dialogs.length, 0);
});

test("every line of the step and the question is translated in the five dictionaries", () => {
  const dir = fileURLToPath(new URL("../../system-ui-server/src/client/i18n/", import.meta.url));
  const keys = [
    "Continue without your AppMage Account?", "If you continue without it, you won't have:",
    "The Assistant's voice and chat, ready without setting up an AI account of your own",
    "Your settings and files following you to your other computers",
    "Your sign-in carried into AppMageOS once it's installed",
    "You can sign in, or add your own AI account, any time in Settings.",
    "Continue without", "Sign in", "Not now", "Sign in to your AppMage Account",
    "You sign in on the AppMage website in the browser.", "AppMageOS Installer",
  ];
  for (const lang of ["en", "es", "ar", "ta", "hi"]) {
    const dict = JSON.parse(readFileSync(`${dir}${lang}.json`, "utf8"));
    for (const key of keys) {
      assert.ok(typeof dict[key] === "string" && dict[key].trim(), `${lang}: ${key}`);
      if (lang !== "en" && key !== "AppMageOS Installer") assert.notEqual(dict[key], key, `${lang} translates: ${key}`);
    }
  }
});

// Security review 2026-12-17: whether the sign-in joins the computer you install is the portal's
// word (machine.atInstall, surfaced as status.joinAtInstall), never inferred from its scope; a
// portal that can't do it yet is said plainly, translated, and the person stays signed in.
test("joining the computer you install: the portal's word only, and said plainly when it isn't available", async t => {
  const { app, click } = fixture(t);
  app.rpc = async (method) => method === "AppMageAccountRpc.status" ? app.account : { ok: true, started: true, joinAtInstall: false, joinAtInstallUnavailable: true };
  await click("#installer-account-signin");
  assert.equal(app.accountJoinUnavailable, true);
  app.account = { ...SIGNED_IN, scope: "account store ai sync machine:join" };
  assert.equal(app.accountJoinsAtInstall(), false, "a scope alone never says the computer joins");
  assert.match(app.renderAvailable(), /data-testid="installer-account-join-unavailable"[^>]*>Joining the computer you install to your account isn't available yet/);
  app.account = { ...SIGNED_IN, joinAtInstall: true };
  assert.equal(app.accountJoinsAtInstall(), true);
  assert.doesNotMatch(app.renderAvailable(), /installer-account-join-unavailable/);
});
