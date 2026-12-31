// A container's Update was on every installed container and always refused; its CLI button had no handler at all.
import test from "node:test";
import assert from "node:assert/strict";
import { appCenterComponent } from "./helpers/app-center-component-fixture.js";

const redis = { id: "redis", provider: "oci", name: "Redis", contentType: "container", installed: true, running: true, cliCommand: ["redis-cli"], capabilities: {} };

function build(t) {
  const app = appCenterComponent();
  t.after(() => app.destroy());
  app.t = text => text;
  Object.assign(app, { activeTasks: [], state: { providers: [], appTypes: [] }, apps: [redis] });
  return app;
}
const count = (html, name) => html.split(name).length - 1;

test("Update shows once, and only when there is one", t => {
  const app = build(t);
  for (const manage of [false, true]) {
    assert.equal(count(app.catalogActions(redis, manage), "ac-update"), 0);
    assert.equal(count(app.catalogActions({ ...redis, updateAvailable: true }, manage), "ac-update"), 1);
  }
  assert.equal(count(app.containerActions({ ...redis, updateAvailable: true }), "ac-update"), 1, "in its details too");
});

test("CLI opens the container's command line", async t => {
  const app = build(t);
  assert.match(app.catalogActions(redis), /ac-container-cli/);
  let click;
  const button = { dataset: { id: "redis" }, addEventListener: (_type, fn) => { click = fn; } };
  app.wireCatalogActions({ querySelectorAll: selector => (selector === ".ac-container-cli" ? [button] : []) });
  const ran = [];
  app.runCommand = (id, input) => ran.push([id, input]);
  click({ stopPropagation() {} });
  assert.deepEqual(ran, [["appcenter.container.cli", { id: "redis" }]]);
  const calls = [];
  app.model.live = () => ({ rpc: async (...call) => { calls.push(call); } });
  app.model.find = () => redis;
  assert.deepEqual(await app.model.openContainerCli({ id: "redis" }), { id: "redis", opened: "org.appmage.Terminal" });
  assert.deepEqual(calls, [["AppCenterRpc.openContainerCli", { appId: "redis" }]]);
  app.model.find = () => ({ ...redis, running: false });
  await assert.rejects(app.model.openContainerCli({ id: "redis" }), /running/);
});
