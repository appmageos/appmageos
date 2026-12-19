import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { BUILTIN_APPS } from "../src/server/services/DesktopAppRegistryService.js";
import { agentSourceText } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

const componentsDir = new URL("../src/client/components/", import.meta.url);
const componentSource = app => app.componentSource
  ? new URL(`../../../../../${app.componentSource}`, import.meta.url)
  : new URL(`${app.component}.js`, componentsDir);
const rpcSourceUrl = new URL("../src/server/rpc/FileManagerRpc.js", import.meta.url);

test("shared FileManager RPC ownership is explicit, source-reviewed and derived into app contracts", async () => {
  const [source, base, appsJson, rpcJson] = await Promise.all([
    readFile(rpcSourceUrl, "utf8"),
    readFile(new URL("app-shell/OsAppShellBase.js", componentsDir), "utf8"),
    agentSourceText("apps"),
    agentSourceText("rpc")
  ]);
  const ownersBlock = source.match(/static ownerApps = \[([^\]]+)\]/u)?.[1];
  assert.ok(ownersBlock, "FileManager RPC ownership must be declared in its source class");
  const owners = [...ownersBlock.matchAll(/"(org\.appmage\.[^"]+)"/gu)].map(match => match[1]);
  assert.equal(new Set(owners).size, owners.length);
  const registered = new Set(BUILTIN_APPS.map(app => app.id));
  for (const owner of owners) assert.equal(registered.has(owner), true, `${owner}: owner must be an authoritative built-in`);
  const direct = ["Calendar", "Files", "Photos", "Wallet"];
  const inherited = ["Draw", "Office", "TextEditor"];
  assert.deepEqual([...owners].sort(), [...direct, ...inherited].map(name => `org.appmage.${name}`).sort());
  for (const name of direct) {
    const app = BUILTIN_APPS.find(item => item.id === `org.appmage.${name}`);
    assert.match(await readFile(componentSource(app), "utf8"), /FileManagerRpc\./u,
      `${name}: direct FileManager RPC use must remain source-visible`);
  }
  assert.match(base, /FileManagerRpc\.readFile/u);
  assert.match(base, /FileManagerRpc\.writeFile/u);
  for (const name of inherited) {
    const app = BUILTIN_APPS.find(item => item.id === `org.appmage.${name}`);
    assert.match(await readFile(componentSource(app), "utf8"), /documentMode:\s*true/u,
      `${name}: inherited file RPC ownership requires document mode`);
  }
  const apps = JSON.parse(appsJson).apps;
  const methods = JSON.parse(rpcJson).methods.filter(method => method.id.startsWith("FileManagerRpc."));
  assert.ok(methods.length > 0);
  for (const method of methods) assert.deepEqual([...method.ownerApps].sort(), [...owners].sort());
  for (const app of apps) {
    const references = app.rpc.filter(id => id.startsWith("FileManagerRpc."));
    assert.equal(references.length, owners.includes(app.id) ? methods.length : 0,
      `${app.id}: per-app RPC references must derive only from explicit ownership`);
  }
});
