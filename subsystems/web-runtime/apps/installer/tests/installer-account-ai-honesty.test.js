// The first-run AppMage Account step says what the account gives (three short
// benefits and the Free plan's limits). What Not now means (the Assistant needs the account or an
// AI account of one's own, which is a real alternative) is said once, in the question Not now asks
// (installer-account-prominence.test.js), not as a paragraph under the step.
import test from "node:test";
import assert from "node:assert/strict";
import { OsInstallerApp } from "../src/client/components/OsInstallerApp.js";

function step(account) {
  const app = Object.create(OsInstallerApp.prototype);
  Object.assign(app, { t: (s, p = {}) => Object.entries(p).reduce((x, [k, v]) => x.replaceAll(`{${k}}`, String(v)), s), escape: (s) => String(s), account, busy: false });
  return app.renderAccountStep();
}

test("signed out: three benefits and the Free plan's limits", () => {
  const html = step({ signedIn: false });
  for (const line of [
    "Talk to your Assistant hands-free: just say its name",
    "It can set things up, find files and run apps for you",
    "Your settings and files follow you to every computer",
    "Free includes voice and chat, with an hourly and weekly limit.",
  ]) assert.ok(html.includes(line), line);
  assert.match(html, /id="installer-account-signin"/);
  assert.doesNotMatch(html, /Sign in to try the Assistant, the App Center/);
});

test("signed in: no sales lines, just who is signed in", () => {
  const html = step({ signedIn: true, email: "person@example.invalid" });
  assert.match(html, /Signed in as person@example\.invalid/);
  assert.doesNotMatch(html, /installer-account-not-now|hourly and weekly/);
});
