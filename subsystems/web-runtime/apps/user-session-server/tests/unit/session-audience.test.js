// Every entry of a session has an audience (shared/audience.js): methods, events both ways, routes.
import { describe, expect, test } from "bun:test";
import { BaseRpc } from "../../src/runtime-kit/BaseRpc.js";
import { ServiceRegistry } from "../../src/session/ServiceRegistry.js";
import { SessionServer } from "../../src/session/SessionServer.js";
import { INBOUND_EVENTS, authenticateGatewayIdentity, authenticateGatewayRequest } from "../../src/session/main.js";
import { AUDIENCES, INSTALLED_APP, LOGIN_SCREEN, PERSON, callerOf } from "../../src/shared/audience.js";
import { requestEnvelope } from "../../src/shared/protocol.js";

const account = (roles) => ({ userId: "unix:1000", osUser: { uid: 1000, roles } });
const PERSON_PAGE = { ...account(["os:user"]), appId: "user-session-server", permissions: ["*"] };
const LOGIN_PAGE = { ...account(["os:greeter"]), appId: "os-core", permissions: [] };
const LOCAL_ON_GREETER = { ...LOGIN_PAGE, permissions: ["*"], localProgram: true };
const APP = { ...account(["os:user"]), appId: "com.example.notes", trust: "local", permissions: [] };

class PagesRpc extends BaseRpc {
  async forLogin() { return "ok"; }
  async forPerson() { return "private"; }
}

const socket = () => ({ bufferedAmount: 0, sent: [], send(payload) { this.sent.push(JSON.parse(payload)); return payload.length; }, close() {} });
const topics = (ws) => ws.sent.filter((frame) => frame.type === "event").map((frame) => frame.topic);

function runtime(identity = PERSON_PAGE) {
  const registry = new ServiceRegistry();
  registry.registerRpc(PagesRpc, { forLogin: { permission: "system-only", loginScreen: true }, forPerson: { permission: "system-only" } });
  return new SessionServer({ registry, authenticate: async () => identity, logger: { error() {}, warn() {}, info() {} }, inboundEvents: INBOUND_EVENTS });
}
const connect = async (server, identity) => { const ws = socket(); return { ws, state: await server.openConnection(ws, identity) }; };
const send = (server, state, frame) => server.handleMessage(state, JSON.stringify({ v: 1, ...frame }));
const call = async (server, identity, method) => {
  const { ws, state } = await connect(server, identity);
  await server.rpcRouter.handle(state, requestEnvelope("1", method, {}));
  return ws.sent.at(-1);
};

describe("the audience of a session's entries", () => {
  test("callers are told apart by their role and trust", () => {
    expect([PERSON_PAGE, LOGIN_PAGE, LOCAL_ON_GREETER, APP].map(callerOf)).toEqual([PERSON, LOGIN_SCREEN, PERSON, INSTALLED_APP]);
    expect(callerOf({ ...account(["os:user"]), appId: "com.example.notes" })).toBe(INSTALLED_APP); // no trust claimed: not system
  });

  test("the login screen calls only the methods declared for it", async () => {
    const server = runtime();
    expect((await call(server, LOGIN_PAGE, "PagesRpc.forLogin")).result).toBe("ok");
    expect((await call(server, LOGIN_PAGE, "PagesRpc.forPerson")).error.code).toBe("PERMISSION_DENIED");
    expect((await call(server, LOCAL_ON_GREETER, "PagesRpc.forPerson")).result).toBe("private");
    expect((await call(server, PERSON_PAGE, "PagesRpc.forPerson")).result).toBe("private");
  });

  test("an event reaches only its audience, broadcast, by room or to one connection", async () => {
    const server = runtime();
    const all = { person: await connect(server, PERSON_PAGE), login: await connect(server, LOGIN_PAGE), app: await connect(server, APP) };
    for (const { state } of Object.values(all)) for (const topic of ["notification-received", "SETTINGS_CHANGED", "connectivity-changed", "directory-changed", "not-declared"]) await send(server, state, { type: "subscribe", topic });
    for (const topic of ["notification-received", "SETTINGS_CHANGED", "connectivity-changed", "directory-changed", "not-declared"]) server.io.emit(topic, {});
    expect(topics(all.person.ws)).toHaveLength(5);
    expect(topics(all.login.ws)).toEqual(["SETTINGS_CHANGED", "connectivity-changed"]);
    expect(topics(all.app.ws)).toEqual([]); // nothing is known of this app: no grant, not even the basics

    for (const { ws } of Object.values(all)) ws.sent.length = 0;
    server.io.to("userId:unix:1000").emit("notification-received", { text: "private" });
    expect(topics(all.person.ws)).toEqual(["notification-received"]);
    expect([...topics(all.login.ws), ...topics(all.app.ws)]).toEqual([]);

    // The answer to the app's own call comes over its own connection.
    server.io.to(all.app.state.id).emit("directory-changed", {});
    server.transport.createSocketFacade(all.app.state).emit("ui-controller:command", {});
    server.transport.createSocketFacade(all.app.state).emit("terminal:data", {});
    expect(topics(all.app.ws)).toEqual(["directory-changed", "ui-controller:command"]);
  });

  test("a page asking for an event that is not for it is told so", async () => {
    const server = runtime();
    const { ws, state } = await connect(server, APP);
    await send(server, state, { type: "subscribe", id: "s", topic: "notification-received" });
    expect(ws.sent.at(-1).error.code).toBe("EVENT_NOT_ALLOWED");
    expect(state.subscriptions.size).toBe(0);
  });

  test("an inbound event is taken only from its audience, and every one names it", async () => {
    for (const [topic, policy] of Object.entries(INBOUND_EVENTS)) {
      expect(policy.audience?.length, topic).toBeGreaterThan(0);
      expect(policy.audience.every((caller) => AUDIENCES.includes(caller)), topic).toBe(true);
    }
    const server = runtime();
    const got = [];
    server.io.on("connection", (page) => { for (const topic of ["forward-panel-click", "boot:mark"]) page.on(topic, () => { got.push(topic); }); });
    for (const identity of [PERSON_PAGE, LOGIN_PAGE, APP]) {
      const { state } = await connect(server, identity);
      await send(server, state, { type: "event", topic: "forward-panel-click", data: {} });
      await send(server, state, { type: "event", topic: "boot:mark", data: { name: "x" } });
    }
    expect(got).toEqual(["forward-panel-click", "boot:mark", "boot:mark"]);
  });

  test("a route answers only its audience; a local program on the private socket is served", async () => {
    const statuses = async (identity, headers = { "x-appmage-uid": "1000" }) => {
      const server = runtime(identity);
      const files = server.appServer.getFileServer();
      for (const access of ["session", "login", "link"]) files.registerHandler(`/${access}`, { access, bytes: "user" }, (_req, res) => res.send("x"));
      return Promise.all(["session", "login", "link"].map(async (name) => (await server.fetch(new Request(`http://localhost/${name}`, { headers }))).status));
    };
    expect(await statuses(PERSON_PAGE)).toEqual([200, 200, 200]);
    expect(await statuses(LOGIN_PAGE)).toEqual([403, 200, 200]);
    expect(await statuses(APP)).toEqual([403, 403, 200]);
    expect(await statuses(LOGIN_PAGE, {})).toEqual([200, 200, 200]);
  });

  test("only an opening frame can say it is a local program, never a page's request", () => {
    const uid = process.getuid();
    expect(authenticateGatewayIdentity({ uid, appId: "user-session-server", local: true }).localProgram).toBe(true);
    expect(authenticateGatewayIdentity({ uid, appId: "com.example.notes", trust: "local", local: true }).localProgram).toBeUndefined();
    const request = new Request("http://localhost/rpc", { headers: { "x-appmage-uid": String(uid), "x-appmage-local": "true" } });
    expect(authenticateGatewayRequest(request).localProgram).toBeUndefined();
  });
});
