// The router runs a call of an installed app with the places that the permission gate judged. Without that, every other
// check of these places (files-approved-places.test.js, files-handed-on.test.js) would hold only in the tests.
import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BaseRpc, defineRpcMethod } from "../../user-session-server/src/runtime-kit/index.js";
import { EventTransport } from "../../user-session-server/src/session/EventTransport.js";
import { RequestContext } from "../../user-session-server/src/session/RequestContext.js";
import { RpcRouter } from "../../user-session-server/src/session/RpcRouter.js";
import { ServiceRegistry } from "../../user-session-server/src/session/ServiceRegistry.js";
import { usingPlaces } from "../src/server/helpers/open-places.js";
import { forAnApp } from "../src/server/permissions/ApprovedPlaces.js";
import { appDataFolder, permissionGate } from "../src/server/permissions/PermissionGate.js";

const APP = "local.me.Notes", logger = { error() {} };
const oldData = process.env.XDG_DATA_HOME;
let dir, home, call, seen;

class PlaceRpc extends BaseRpc {
  async read({ file, other }) {
    seen.push(forAnApp());
    return { text: await usingPlaces(async (places) => (await places.file(other || file)).handle.readFile("utf8")) };
  }
}
defineRpcMethod(PlaceRpc, "read", { permission: "files.read", paths: { file: "read" } });

beforeEach(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "appmage-router-places-"))); home = path.join(dir, "home"); seen = []; process.env.XDG_DATA_HOME = path.join(home, ".local/share");
  Object.defineProperty(permissionGate, "file", { configurable: true, get: () => path.join(dir, "grants.json") });
  const registry = new ServiceRegistry(), context = new RequestContext(), transport = new EventTransport({ logger });
  registry.registerRpc(PlaceRpc);
  await registry.initialize({ getContextManager: () => context, getService: (name) => registry.getService(name) });
  const router = new RpcRouter({ registry, context, transport, appServer: null, logger });
  call = async (identity, params) => {
    const ws = { bufferedAmount: 0, sent: [], send(text) { this.sent.push(JSON.parse(text)); return text.length; }, close() {} };
    await router.handle(transport.attach(ws, { userId: "unix:1000", session: {}, permissions: ["*"], osUser: { home, uid: 1000 }, ...identity }), { type: "request", id: "1", method: "PlaceRpc.read", params });
    return ws.sent[0];
  };
});
afterEach(async () => { await permissionGate.remove(APP); delete permissionGate.file; if (oldData === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = oldData; fs.rmSync(dir, { recursive: true, force: true }); });

test("an installed app's call may use only the file that was judged; the person's own surfaces are not limited", async () => {
  const own = appDataFolder(APP), file = path.join(own, "a.txt"), other = path.join(home, "other.txt");
  fs.mkdirSync(own, { recursive: true }); fs.writeFileSync(file, "mine"); fs.writeFileSync(other, "not named");
  await permissionGate.install({ appId: APP, trust: "local", permissions: ["files.read"] });
  expect((await call({ appId: APP, trust: "local" }, { file })).result).toEqual({ text: "mine" });
  expect((await call({ appId: APP, trust: "local" }, { file, other })).error.code).toBe("PLACE_NOT_APPROVED");
  expect((await call({ appId: "user-session-server" }, { file, other })).result).toEqual({ text: "not named" });
  expect(seen).toEqual([true, true, false]);
});
