// Remove asks before it removes anything, and says when an app's own files go with it. It used to act on the click.
import test from "node:test";
import assert from "node:assert/strict";
import { appCenterComponent } from "./helpers/app-center-component-fixture.js";

function build(t, answer, providers = []) {
  const app = appCenterComponent();
  t.after(() => app.destroy());
  const asked = [], ran = [];
  app.t = (text, values) => Object.entries(values || {}).reduce((out, [name, value]) => out.replace(`{${name}}`, value), text);
  app.state = { providers };
  app.requiresElevation = () => false;
  app.destructiveDialog = async (message) => { asked.push(message); return answer; };
  app.confirmBoxInstall = async () => { asked.push("plan"); return { approved: "digest" }; };
  app.runCommand = async (id, input) => { ran.push([input.operation, input.provider, input.id]); return { taskId: "t" }; };
  const button = (provider, extra = {}) => ({ disabled: false, dataset: { id: "org.example.Paint", name: "Paint", provider, installed: "true", ...extra }, classList: { contains: () => false } });
  return { app, asked, ran, button };
}

test("Cancel removes nothing, for every kind of app, and the button works again", async (t) => {
  const { app, asked, ran, button } = build(t, false);
  for (const provider of ["flatpak", "store", "windows", "android", "oci", "subsystem", "cli", "appmage"]) {
    const control = button(provider);
    assert.equal(await app.humanChange(control), null);
    assert.equal(control.disabled, false);
  }
  assert.equal(asked.length, 8);
  assert.ok(asked.every(message => message.includes("Paint")));
  assert.deepEqual(ran, []);
});

test("a yes removes it", async (t) => {
  const { app, ran, button } = build(t, true);
  await app.humanChange(button("flatpak"));
  assert.deepEqual(ran, [["uninstall", "flatpak", "org.example.Paint"]]);
});

test("Windows and Android apps are named as losing their own files; others are not", async (t) => {
  const { app, asked, button } = build(t, false);
  for (const provider of ["windows", "android", "flatpak"]) await app.humanChange(button(provider));
  assert.deepEqual(asked.map(message => /files it keeps/.test(message)), [true, true, false]);
});

test("a source with its own plan card asks once, there; installing asks nothing new", async (t) => {
  const { app, asked, ran, button } = build(t, true, [{ id: "arch", transactionPlan: true }]);
  await app.humanChange(button("arch"));
  await app.humanChange(button("flatpak", { installed: "false" }));
  assert.deepEqual(asked, ["plan"]);
  assert.deepEqual(ran.map(([operation]) => operation), ["uninstall", "install"]);
});
