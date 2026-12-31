// Every app's menu has Help, which opens that app's guide; no app writes the entry itself.
import test from "node:test";
import assert from "node:assert/strict";

globalThis.document ??= { getElementById: () => null, createElement: () => ({}), head: { appendChild() {} }, removeEventListener() {} };
const { OsAppShellBase } = await import("../src/client/components/app-shell/OsAppShellBase.js");
const shell = (config = {}) => Object.assign(Object.create(OsAppShellBase.prototype), { config: { appId: "org.appmage.Files", ...config } });
const ids = (model) => model.map((item) => item.id || item.type);

test("Help stands before Close, with lines around it, and else at the end", () => {
  const line = { type: "separator" }, open = { id: "open" }, close = { id: "close", icon: "x-lg" };
  assert.deepEqual(ids(shell().withHelp([open, line, close])), ["open", "separator", "app.help", "separator", "close"]);
  assert.deepEqual(ids(shell().withHelp([open])), ["open", "separator", "app.help"]);
  assert.deepEqual(ids(shell().withHelp([])), ["app.help"]);
});

test("an app with an entry of its own, Help itself, a dialog and a window without a menu get none", () => {
  const own = [{ id: "own", opensHelp: true }];
  assert.equal(shell().withHelp(own), own);
  for (const config of [{ appId: "org.appmage.Help" }, { dialog: true }, { menuEnabled: false }]) assert.deepEqual(shell(config).withHelp([]), []);
});

test("it opens the Help app at the app's own guide, and a refusal is not silent", async () => {
  const calls = [], app = shell();
  app.rpc = async (...call) => { calls.push(call); return { success: calls.length === 1 }; };
  await app.withHelp([])[0].action();
  assert.deepEqual(calls[0], ["DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Help", tab: "org.appmage.Files" }]);
  await assert.rejects(app.openHelp());
});
