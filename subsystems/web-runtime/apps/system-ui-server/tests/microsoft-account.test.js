// Microsoft accounts: signing in, renewing the sign-in, and the requests Mail, Calendar and Contacts share (MicrosoftGraph, accountHttp).
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFile } from "node:fs/promises";
import { accountHttp } from "../src/server/accounts/accountHttp.js";
import MicrosoftProvider from "../src/server/accounts/providers/MicrosoftProvider.js";
import { AccountProviderRegistry, accountProviderRegistry } from "../src/server/accounts/AccountProviderRegistry.js";
import UserAccountService from "../src/server/services/UserAccountService.js";
import { isExplicitRejection } from "../src/server/accounts/accountFailure.js";
import { isNetworkError } from "../src/server/helpers/online-gate.js";
import { fakeMicrosoft } from "./helpers/fake-microsoft.js";

const withMicrosoft = async (run) => {
  const ms = await fakeMicrosoft();
  try { await run(ms, ms.connect(new MicrosoftProvider())); } finally { await ms.close(); }
};
const account = () => new UserAccountService({ isTestEnvironment: true, io: { emit() {} }, getService: async () => null });

test("without an app registration nobody is sent to a sign-in that can't work", async () => {
  const provider = accountProviderRegistry.getProvider("microsoft"), before = provider.clientId;
  provider.clientId = "";
  const service = account();
  try {
    const listed = accountProviderRegistry.listProviders().find((p) => p.id === "microsoft");
    assert.equal(listed.available, false);
    assert.deepEqual(listed.unavailableReason, { code: "app_not_registered", text: "Microsoft accounts can't be connected yet." });
    assert.ok(new AccountProviderRegistry().listProviders().filter((p) => p.id !== "microsoft").every((p) => p.available === true && p.unavailableReason === null));
    await assert.rejects(service.startOAuthFlow({ providerId: "microsoft" }), { code: "app_not_registered", message: "Microsoft accounts can't be connected yet." });
    assert.equal(service._pendingOAuthSessions.size, 0);
    await assert.rejects(provider.refreshToken(null, { refreshToken: "r" }), (e) => e.code === "app_not_registered" && !isExplicitRejection(e));
  } finally { provider.clientId = before; await service.onServerStop(); }
});

test("AppMageOS is registered with Microsoft: an account can be connected, and an organization's approval is spoken of", () => {
  const listed = new AccountProviderRegistry().listProviders();
  const microsoft = listed.find((p) => p.id === "microsoft");
  assert.deepEqual([microsoft.available, microsoft.unavailableReason], [true, null]);
  assert.match(new MicrosoftProvider().clientId, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u);
  assert.match(microsoft.signInNote, /organization's administrator/u);
  assert.ok(listed.filter((p) => p.id !== "microsoft").every((p) => p.signInNote === null));
});

// Until a real Microsoft mailbox was tried; it can be connected in Settings.
test("no page advertises Microsoft accounts", async () => {
  const panel = await readFile(new URL("../../settings/src/client/components/panels/OnlineAccountsPanel.js", import.meta.url), "utf8");
  assert.doesNotMatch(panel, /data-i18n="Connect[^"]*Microsoft/u);
  const mail = await readFile(new URL("../../mail/src/client/components/OsMailApp.js", import.meta.url), "utf8");
  assert.doesNotMatch(mail, /Microsoft 365|chip-dot microsoft/u);
});

test("signing in asks for a lasting sign-in, comes back to localhost, and the account has its real address", () => withMicrosoft(async (ms) => {
  const provider = accountProviderRegistry.getProvider("microsoft"), { clientId, loginUrl, graphUrl } = provider;
  ms.connect(provider);
  const service = account();
  try {
    const { authUrl, state, redirectUri } = await service.startOAuthFlow({ providerId: "microsoft" });
    const asked = new URL(authUrl).searchParams;
    ms.scope = asked.get("scope");
    for (const scope of ["offline_access", "User.Read", "Mail.ReadWrite", "Mail.Send", "Calendars.ReadWrite", "Contacts.Read"]) assert.ok(ms.scope.split(" ").includes(scope), scope);
    assert.doesNotMatch(ms.scope, /Chat|Files|Contacts\.ReadWrite/u, "nothing is asked for that no app uses");
    assert.match(redirectUri, /^http:\/\/localhost:\d+\/auth\/callback\/oauth$/u);
    assert.equal(asked.get("client_id"), "test-app");
    const answer = await fetch(`${redirectUri.replace("localhost", "127.0.0.1")}?code=c&state=${state}`);
    assert.equal(answer.status, 200, service.checkOAuthFlow(state).message);
    const [added] = service.listAccounts();
    assert.equal(added.username, "me@example.test");
    const kept = await service.getCredentials(added.id);
    assert.equal(kept.refreshToken, ms.refreshToken);
    assert.equal((await provider.verifyConnection(added, kept)).healthy, true);
    // A later version may bring another app ID: this account's renewals still name the one it signed in with.
    provider.clientId = "another-app";
    const renewal = ms.requests.length;
    assert.equal((await provider.refreshToken(added, kept)).clientId, "test-app");
    assert.match(String(ms.requests.slice(renewal).map((r) => JSON.stringify(r)).join()), /test-app/u);
  } finally { Object.assign(provider, { clientId, loginUrl, graphUrl }); await service.onServerStop(); }
}));

test("a renewal keeps the new refresh token: the old one stops working", () => withMicrosoft(async (ms, provider) => {
  let creds = ms.credentials();
  for (let i = 0; i < 3; i += 1) {
    ms.expire();
    const graph = provider.graph(creds, async (renewed) => { creds = renewed; });
    assert.equal((await graph.request("GET", "me")).id, "u1");
    assert.equal(creds.refreshToken, ms.refreshToken);
  }
  assert.equal(ms.renewals, 3);
}));

test("several requests at once renew the sign-in once", () => withMicrosoft(async (ms, provider) => {
  const graph = provider.graph(ms.credentials());
  ms.expire();
  await Promise.all([1, 2, 3, 4].map(() => graph.request("GET", "me")));
  assert.equal(ms.renewals, 1);
}));

test("a refused sign-in, a busy service and no connection are told apart", () => withMicrosoft(async (ms, provider) => {
  const old = ms.credentials();
  ms.expire(); ms.revoked = true;
  await assert.rejects(provider.graph(old).request("GET", "me"), (e) => e.oauthError === "invalid_grant" && isExplicitRejection(e));
  ms.revoked = false;
  ms.next({ place: /token/u, status: 400, json: { error: "temporarily_unavailable", error_description: "busy" } });
  await assert.rejects(provider.refreshToken(null, ms.credentials()), (e) => e.status === 503 && !isExplicitRejection(e));
  await ms.down();
  await assert.rejects(provider.graph(ms.credentials()).request("GET", "me"), (e) => e.status === undefined && /^ECONN/u.test(e.code) && isNetworkError(e));
}));

test("a POST that may have worked is never repeated; what was not carried out is", () => withMicrosoft(async (ms, provider) => {
  const graph = provider.graph(ms.credentials()), count = (method) => ms.requests.filter((r) => r.method === method && r.place === "me/things").length;
  const made = [];
  ms.route("POST", /^me\/things$/u, ({ json }) => { made.push(json); return { status: 201, json: { id: "t" } }; });
  ms.route("GET", /^me\/things$/u, () => ({ json: { value: made } }));
  ms.next({ method: "POST", after: true, drop: true });
  await assert.rejects(graph.request("POST", "me/things", { body: { a: 1 } }), (e) => e.status === undefined && isNetworkError(e));
  ms.next({ method: "POST", status: 503 });
  await assert.rejects(graph.request("POST", "me/things", { body: { a: 2 } }), { status: 503 });
  assert.equal(count("POST"), 2);
  ms.next({ method: "POST", status: 429, headers: { "retry-after": "0" } });
  assert.deepEqual(await graph.request("POST", "me/things", { body: { a: 3 } }), { id: "t" });
  assert.deepEqual(made, [{ a: 1 }, { a: 3 }]);
  ms.next({ method: "GET", status: 503, headers: { "retry-after": "0" } });
  assert.equal((await graph.request("GET", "me/things")).value.length, 2);
  // Nobody waits for minutes: the caller is told how long.
  ms.next({ method: "GET", status: 429, headers: { "retry-after": "120" }, json: { error: { code: "TooManyRequests", message: "slow down" } } });
  await assert.rejects(graph.request("GET", "me/things"), { status: 429, code: "TooManyRequests", retryAfterMs: 120_000 });
}));

test("one's own headers, links from answers, and never another server", () => withMicrosoft(async (ms, provider) => {
  const graph = provider.graph(ms.credentials());
  ms.route("PATCH", /^me\/things\/(.+)$/u, ({ headers, match }) => (headers["if-match"] === "e1" ? { json: { id: match[1], prefer: headers.prefer } } : { status: 412, json: { error: { code: "ErrorIrresolvableConflict", message: "changed" } } }));
  ms.route("DELETE", /^me\/things\/(.+)$/u, () => ({ status: 204 }));
  assert.deepEqual(await graph.request("PATCH", "me/things/1", { body: {}, headers: { "If-Match": "e1", Prefer: "x" } }), { id: "1", prefer: "x" });
  await assert.rejects(graph.request("PATCH", "me/things/1", { body: {}, headers: { "If-Match": "e0" } }), { status: 412, code: "ErrorIrresolvableConflict" });
  assert.deepEqual(await graph.request("DELETE", "me/things/1"), {});
  await assert.rejects(graph.request("GET", "me/things/none"), { status: 404 });
  assert.equal((await graph.request("GET", `${ms.origin}/v1.0/me?$skiptoken=x`)).id, "u1");
  const other = await fakeMicrosoft();
  try {
    await assert.rejects(graph.request("GET", `${other.origin}/v1.0/me`), { code: "FOREIGN_LINK" });
    assert.equal(other.requests.length, 0);
  } finally { await other.close(); }
}));

test("accountHttp: any method, 207 and redirects are answers, errors keep their status, a limit on the size", async () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/moved") { res.writeHead(301, { Location: "http://elsewhere.example/" }); return res.end(); }
    if (req.url === "/xml") { res.writeHead(403, { "content-type": "text/xml" }); return res.end("<error/>"); }
    if (req.url === "/big") return res.end(Buffer.alloc(5000));
    res.writeHead(207, { ETag: "\"1\"", DAV: "1, calendar-access" });
    return res.end(`<m>${req.method} ${req.headers.depth}</m>`);
  });
  await new Promise((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  const at = `http://127.0.0.1:${server.address().port}`;
  try {
    const found = await accountHttp(`${at}/`, { method: "PROPFIND", headers: { Depth: "1" }, body: "<x/>" });
    assert.deepEqual([found.status, found.text, found.headers.etag, found.headers.dav], [207, "<m>PROPFIND 1</m>", "\"1\"", "1, calendar-access"]);
    const moved = await accountHttp(`${at}/moved`);
    assert.deepEqual([moved.status, moved.headers.location], [301, "http://elsewhere.example/"]);
    await assert.rejects(accountHttp(`${at}/xml`), { status: 403, text: "<error/>" });
    await assert.rejects(accountHttp(`${at}/big`, { maxBytes: 1000 }), { code: "TOO_LARGE" });
    await assert.rejects(accountHttp("http://example.com/"), { code: "not-encrypted" });
  } finally { server.closeAllConnections?.(); await new Promise((resolve) => { server.close(resolve); }); }
});
