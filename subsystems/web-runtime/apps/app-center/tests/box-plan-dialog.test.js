// 2026-12-17, fresh install: Install on an Android app showed "Confirm Installation" with no card, pinned over the
// toolbar at the window's top-left, and its message was the service's raw text "Machines storage listing failed for
// components (EACCES)". These tests fail on that code.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { OsAppCenterApp } from "../src/client/components/OsAppCenterApp.js";
import { appCenterComponent } from "./helpers/app-center-component-fixture.js";

const tick = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));
const asset = name => fs.readFileSync(fileURLToPath(new URL(`../../system-ui-server/src/client/assets/${name}`, import.meta.url)), "utf8");

test("the Box plan card names a defined surface token and centres itself as a modal", () => {
  const rule = OsAppCenterApp.styles.match(/\.ac-box-plan\{[^}]*\}/)?.[0] || "";
  const background = rule.match(/background:var\((--[\w-]+)/)?.[1];
  assert.ok(background, "the card has a background");
  assert.match(asset("themes.css"), new RegExp(`${background}\\s*:`), `${background} is a defined theme token, not a transparent card`);
  assert.match(OsAppCenterApp.styles, /dialog\.ac-box-plan:modal\{[^}]*margin:auto/);
  assert.match(OsAppCenterApp.styles, /\.ac-box-plan::backdrop\{[^}]*background:/);
});

test("the shared reset keeps a modal dialog centred", () => {
  const styles = asset("styles.css");
  const layer = styles.slice(styles.indexOf("@layer reset"));
  assert.match(layer, /\* \{[^}]*margin: 0/, "the reset still zeroes margins");
  assert.match(layer, /dialog:modal \{\s*margin: auto;/, "and gives a modal dialog its centring back");
});

test("a failed Box plan is explained with a way to Boxes, never the service's raw text", async t => {
  const app = appCenterComponent();
  t.after(() => app.destroy());
  const raw = "Machines storage listing failed for components (EACCES)";
  const node = (tag, className = "", text = "") => ({ tag, className, textContent: text, children: [],
    append(...children) { this.children.push(...children); }, replaceChildren(...children) { this.children = children; this.textContent = ""; } });
  const fields = { select: { value: "" }, strong: { textContent: "" }, section: node("section"), '[value="install"]': {} };
  const dialog = { querySelector: key => fields[key], showModal() { this.open = true; },
    close(value) { this.open = false; this.returnValue = value; this.onclose(); }, remove() {} };
  const commands = [];
  app.state = { providers: [{ id: "android", boxTarget: true }] };
  app.el = (tag, className, text) => tag === "dialog" ? dialog : node(tag, className, text);
  app.workspaceHost = { appendChild() {} };
  app.t = key => key;
  app.escape = key => key;
  app.rpc = async method => { if (method === "AppCenterRpc.planInstall") throw new Error(raw); return null; };
  app.runCommand = async (id, input) => { commands.push([id, input]); return {}; };
  const result = app.confirmBoxInstall({ id: "android", boxTarget: true }, "org.example", undefined, "install");
  await tick();
  const shown = JSON.stringify(fields.section.children.map(child => child.textContent));
  assert.doesNotMatch(shown, /EACCES|storage listing/, "no raw service text");
  assert.match(shown, /could not be checked/);
  assert.equal(fields['[value="install"]'].disabled, true, "nothing can be installed from a failed plan");
  const open = fields.section.children.find(child => child.tag === "button");
  assert.equal(open.textContent, "Open Boxes");
  open.onclick();
  assert.equal(await result, null);
  assert.deepEqual(commands, [["appcenter.boxes.open", {}]]);
});

test("a failed Box choice puts the explained text in the status line, not the raw error", async t => {
  const app = appCenterComponent();
  t.after(() => app.destroy());
  const statuses = [];
  const button = { dataset: { id: "org.example", provider: "android" }, classList: { contains: () => false } };
  app.state = { providers: [{ id: "android", boxTarget: true }] };
  app.t = key => key;
  app.requiresElevation = () => false;
  app.confirmBoxInstall = async () => { throw new Error("Machines storage listing failed for components (EACCES)"); };
  app.setStatus = (message, tone) => statuses.push([message, tone]);
  assert.equal(await app.humanChange(button), null);
  assert.equal(statuses.length, 1);
  assert.doesNotMatch(statuses[0][0], /EACCES/);
  assert.equal(button.disabled, false);
});

test("a Box that is still being set up is not called broken (2026-12-18)", t => {
  const app = appCenterComponent();
  t.after(() => app.destroy());
  app.t = key => key;
  assert.match(app.boxProblemText({ code: "BOX_BUSY" }), /still being set up/);
  assert.match(app.boxProblemText({ code: "BOX_NEEDS_CLEANUP" }), /Open Machines/);
  assert.match(app.boxProblemText({ message: "raw" }), /could not be checked/);
  // Every refusal from Box admission says what is short (test laptop, 2026-12-19: memory read as "could not be checked").
  const admission = { BOX_RAM_BUSY: /free memory/, BOX_RAM_LIMIT: /free memory/, BOX_MIN_RAM: /enough memory/,
    BOX_DISK_FULL: /disk space/, BOX_PREREQUISITE: /graphics acceleration/, BOX_NETWORK_UNGUARDED: /Restart the computer/ };
  for (const [code, words] of Object.entries(admission)) {
    const text = app.boxProblemText({ code, message: "Close other apps. memory needs 805306368 bytes, 567242752 available." });
    assert.match(text, words, code);
    assert.doesNotMatch(text, /could not be checked|bytes/, code);
  }
});

test("the first plan of a new Box may take minutes, and the dialog says what it waits for", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const app = appCenterComponent();
  t.after(() => app.destroy());
  const fields = { select: { value: "" }, strong: { textContent: "" }, section: { textContent: "", replaceChildren() { this.textContent = ""; }, append() {} }, '[value="install"]': {} };
  const dialog = { querySelector: key => fields[key], showModal() { this.open = true; },
    close(value) { this.open = false; this.returnValue = value; this.onclose(); }, remove() {} };
  let limit;
  app.state = { providers: [{ id: "ubuntu", boxTarget: true }] };
  app.el = tag => tag === "dialog" ? dialog : { append() {} };
  app.workspaceHost = { appendChild() {} };
  app.t = key => key;
  app.escape = key => key;
  app.rpc = async (method, params, options) => {
    if (method !== "AppCenterRpc.planInstall") return null;
    limit = options?.timeoutMs;
    return new Promise(() => {});
  };
  const result = app.confirmBoxInstall({ id: "ubuntu", boxTarget: true }, "galculator", undefined, "install");
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.ok(limit >= 120_000, "it waits longer than the usual minute");
  assert.equal(fields.section.textContent, "Checking…");
  t.mock.timers.tick(5_000);
  assert.match(fields.section.textContent, /Still checking.*few minutes/);
  assert.equal(fields['[value="install"]'].disabled, true, "nothing can be installed before the plan is there");
  dialog.close("cancel");
  assert.equal(await result, null);
  assert.match(app.boxProblemText({ code: "RPC_TIMEOUT" }), /took too long/);
});
