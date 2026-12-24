import { afterEach, expect, test } from "bun:test";
import http from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostAndPort } from "../../src/shared/own-host.js";
import { serveFolder } from "../../../studio/src/server/render/ParityCheck.js";
import { PreviewLan } from "../../../studio/src/server/services/PreviewLan.js";
import AppMageAccountService from "../../../system-ui-server/src/server/services/AppMageAccountService.js";
import UserAccountService from "../../../system-ui-server/src/server/services/UserAccountService.js";

const cleanups = [];
afterEach(async () => { for (const clean of cleanups.splice(0)) await clean(); });
const ask = (port, path, host) => new Promise((resolve, reject) => {
  http.get({ host: "127.0.0.1", port, path, headers: { host }, agent: false }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); }).on("error", reject);
});
const quiet = { info() {}, warn() {}, debug() {}, error() {} };

test("a Host header is a plain name and port, or nothing", () => {
  expect(hostAndPort("LocalHost:7071")).toEqual({ name: "localhost", port: 7071 });
  expect(hostAndPort("[::1]:80")).toEqual({ name: "[::1]", port: 80 });
  for (const bad of [undefined, "", "a b", "user@localhost:1", "localhost:x"]) expect(hostAndPort(bad)).toBeNull();
});

test("every local listener answers under its own names and port only", async () => {
  const dir = await mkdtemp(join(tmpdir(), "own-host-"));
  await writeFile(join(dir, "index.html"), "x");
  const folder = await serveFolder(dir);
  cleanups.push(folder.close, () => rm(dir, { recursive: true, force: true }));

  const account = Object.create(AppMageAccountService.prototype);
  Object.defineProperty(account, "log", { value: quiet });
  account.onCallback = async (_flow, _req, res) => { res.writeHead(200).end(); };
  const signIn = await account.listen({});
  cleanups.push(() => signIn.close());

  const accounts = Object.create(UserAccountService.prototype);
  Object.defineProperty(accounts, "log", { value: quiet });
  Object.assign(accounts, { emit() {}, completeOAuthFlow: async () => {}, _oauthFlowResults: new Map(), _pendingOAuthSessions: new Map([["s", {}]]) });
  const oauthPort = await accounts._startLoopbackServer(0);
  cleanups.push(() => accounts._loopbackServer?.close());

  const lan = Object.create(PreviewLan.prototype);
  lan.handle = async (_req, res) => { res.writeHead(200).end(); };
  await lan.start("127.0.0.1", 0);
  cleanups.push(() => lan.stop());

  for (const [name, port, path] of [["preview check", Number(new URL(folder.url).port), "/"], ["account sign-in", signIn.address().port, "/callback"],
    ["LAN preview", lan.port, "/p/x"], ["online accounts", oauthPort, "/auth/callback/oauth?state=s&code=c"]]) {
    for (const other of [`example.test:${port}`, "127.0.0.1:1", `127.0.0.1.example.test:${port}`]) expect([name, other, await ask(port, path, other)]).toEqual([name, other, 404]);
    expect([name, await ask(port, path, `127.0.0.1:${port}`)]).toEqual([name, 200]);
  }
});
