// An installed app's backend reaches only the sites its granted network permission
// names (app-spec §11.2 security 3). The policy, the sandbox profile it selects, the host-side
// fetch with every check, and the SDK's fetch over the real socket protocol.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AppBackendHost, SANDBOX_SDK_ROOT, sandboxArgs } from "../src/server/app-runtime/AppBackendHost.js";
import { brokerFetch, checkUrl, isInternalAddress, networkPolicy, normalizeHost, pinnedHttpsFetch } from "../src/server/app-runtime/NetworkScope.js";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const manifest = { id: "local.test.Net", name: "Net Test", kind: "app", version: "1", backend: { mode: "proxy", entry: "main.js" },
  commands: [{ id: "get", title: "Get", description: "Fetch a URL.", risk: "read", handler: "backend",
    input: { type: "object", additionalProperties: false, properties: { url: { type: "string" } }, required: ["url"] } }] };
const app = (permissions, grants) => ({ id: "local.test.Net", version: "1", trust: "local", root: "/r", dataFolder: "/d", manifest: { ...manifest, permissions }, grants });
const props = (a) => sandboxArgs(a, { socketPath: "/s", description: "d" }).filter((x) => x.startsWith("--property=")).map((x) => x.slice(11));

test("the policy: unscoped grant = direct network, granted sites = brokered, otherwise none", () => {
  assert.deepEqual(networkPolicy(app(["network"], ["network"])), { mode: "all", domains: [] });
  assert.deepEqual(networkPolicy(app(["network:api.example.org"], ["network:api.example.org"])), { mode: "domains", domains: ["api.example.org"] });
  assert.deepEqual(networkPolicy(app(["network"], ["network:Example.ORG."])), { mode: "domains", domains: ["example.org"] }, "a narrowed grant");
  assert.deepEqual(networkPolicy(app(["network:a.example.org"], ["network"])), { mode: "none", domains: [] }, "an unscoped grant does not widen a scoped declaration");
  assert.deepEqual(networkPolicy(app(["network:a.example.org"], ["network:b.example.org"])), { mode: "none", domains: [] }, "a grant the app never declared");
  assert.deepEqual(networkPolicy(app(["network:a.example.org"], [])), { mode: "none", domains: [] });
  assert.deepEqual(networkPolicy(app([], ["network"])), { mode: "none", domains: [] });
  assert.equal(normalizeHost("bücher.example"), "xn--bcher-kva.example", "IDN compared as punycode");
  for (const bad of ["127.0.0.1", "[::1]", "*.example.org", "example.org:8443", "user@example.org", "", "localhost"]) assert.equal(normalizeHost(bad), null, bad);
});

test("the sandbox: granted sites mean no network in the unit at all (old code gave the whole internet)", () => {
  const scoped = props(app(["network:api.example.org"], ["network:api.example.org"]));
  assert.ok(scoped.includes("PrivateNetwork=yes") && scoped.includes("RestrictAddressFamilies=AF_UNIX"), "no network of its own");
  assert.ok(scoped.some((p) => p.startsWith("Environment=") && p.includes("APPMAGE_NETWORK=broker")));
  const all = props(app(["network"], ["network"]));
  assert.ok(all.includes("RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6") && !all.includes("PrivateNetwork=yes"));
  assert.ok(all.some((p) => p.includes("APPMAGE_NETWORK=direct")));
  const none = props(app([], []));
  assert.ok(none.includes("PrivateNetwork=yes") && none.some((p) => p.includes("APPMAGE_NETWORK=none")));
  assert.notEqual(AppBackendHost.key(app(["network:a.example.org", "network:b.example.org"], ["network:a.example.org"])),
    AppBackendHost.key(app(["network:a.example.org", "network:b.example.org"], ["network:a.example.org", "network:b.example.org"])), "a new grant sets the unit up again");
});

test("URL checks: https, port 443, the exact granted host, no addresses or credentials", () => {
  const ok = ["api.example.org"];
  assert.equal(checkUrl("https://api.example.org/v1?q=1", ok).hostname, "api.example.org");
  assert.equal(checkUrl("https://API.Example.org.:443/", ok).hostname, "api.example.org.");
  for (const bad of ["http://api.example.org/", "https://api.example.org:8443/", "https://evil.com.api.example.org/", "https://api.example.org.evil.com/",
    "https://example.org/", "https://sub.api.example.org/", "https://93.184.215.14/", "https://[2606:2800:220:1::]/", "https://0x7f000001/",
    "https://user:pw@api.example.org/", "wss://api.example.org/", "file:///etc/passwd"]) {
    assert.throws(() => checkUrl(bad, ok), { code: "NETWORK_NOT_ALLOWED" }, bad);
  }
  assert.throws(() => checkUrl("https://xn--bcher-kva.example/", ["bücher.example"]), { code: "NETWORK_NOT_ALLOWED" }, "grants are compared normalized");
  assert.equal(checkUrl("https://bücher.example/", [normalizeHost("bücher.example")]).hostname, "xn--bcher-kva.example");
  for (const a of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.42", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"]) assert.ok(isInternalAddress(a), a);
  for (const a of ["93.184.215.14", "8.8.8.8", "2606:4700::1111"]) assert.ok(!isInternalAddress(a), a);
});

const publicLookup = async () => [{ address: "93.184.215.14", family: 4 }];
const reply = (status, body = "", headers = {}) => new Response(status === 204 ? null : body, { status, headers });

test("the host fetch: refuses other sites, internal addresses and redirects away; follows redirects within the grant", async () => {
  const scoped = app(["network:api.example.org", "network:cdn.example.org"], ["network:api.example.org", "network:cdn.example.org"]);
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push([url, init.method, init.headers]);
    if (url.endsWith("/move")) return reply(302, "", { location: "https://cdn.example.org/file" });
    if (url.endsWith("/away")) return reply(302, "", { location: "https://evil.example.net/steal" });
    if (url.endsWith("/big")) return reply(200, "x".repeat(3 * 1024 * 1024));
    return reply(200, `hello from ${new URL(url).hostname}`, { "set-cookie": "a=b", "content-type": "text/plain" });
  };
  const opts = { fetchImpl, lookup: publicLookup };
  const ok = await brokerFetch(scoped, { url: "https://api.example.org/x", headers: { Host: "evil", "X-Key": "1" } }, opts);
  assert.equal(ok.status, 200);
  assert.equal(ok.body, "hello from api.example.org");
  assert.equal(ok.headers["set-cookie"], undefined);
  assert.deepEqual(seen[0][2], { "x-key": "1" }, "connection headers dropped");
  const moved = await brokerFetch(scoped, { url: "https://api.example.org/move" }, opts);
  assert.equal(moved.url, "https://cdn.example.org/file");
  assert.equal(moved.redirected, true);
  await assert.rejects(brokerFetch(scoped, { url: "https://api.example.org/away" }, opts), { code: "NETWORK_NOT_ALLOWED" }, "a redirect to another site");
  await assert.rejects(brokerFetch(scoped, { url: "https://evil.example.net/" }, opts), { code: "NETWORK_NOT_ALLOWED" });
  await assert.rejects(brokerFetch(scoped, { url: "https://api.example.org/big" }, opts), { code: "RESULT_TOO_LARGE" });
  await assert.rejects(brokerFetch(scoped, { url: "https://api.example.org/" }, { fetchImpl, lookup: async () => [{ address: "127.0.0.1", family: 4 }] }),
    { code: "NETWORK_NOT_ALLOWED" }, "a granted name pointing at the OS");
  await assert.rejects(brokerFetch(scoped, { url: "https://api.example.org/", method: "CONNECT" }, opts), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(brokerFetch(app([], []), { url: "https://api.example.org/" }, opts), { code: "PERMISSION_DENIED" });
  assert.ok(!seen.some(([url]) => url.includes("evil")), "nothing was sent to a site outside the grant");
});

test("the SDK: plain fetch() in a backend with granted sites goes through the OS and is held to them", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-net-"));
  const root = path.join(dir, "app");
  await mkdir(path.join(root, "node_modules/@appmage"), { recursive: true });
  await symlink(SANDBOX_SDK_ROOT, path.join(root, "node_modules/@appmage/app-sdk"));
  await writeFile(path.join(root, "main.js"), `import { app } from "@appmage/app-sdk/server";
app.command("get", async ({ url }) => {
  try { const r = await fetch(url); return { status: r.status, body: await r.text(), url: r.url }; }
  catch (error) { return { error: error.code || error.message }; }
});
`);
  const scoped = { ...app(["network:api.example.org"], ["network:api.example.org"]), root, dataFolder: path.join(dir, "data") };
  const children = [];
  t.after(() => { for (const c of children) c.kill(); });
  let unitState = null;
  const exec = async (file, args) => {
    if (file === "systemctl" && args[1] === "show") return { code: 0, stdout: unitState ? `${unitState}\nactive\n` : "\ninactive\n", stderr: "" };
    if (file !== "systemd-run") return { code: 0, stdout: "", stderr: "" };
    unitState = args.find((a) => a.startsWith("--description=")).slice("--description=".length);
    const socket = args.find((a) => a.startsWith("--socket-property=ListenStream=")).split("=").slice(2).join("=");
    const envLine = args.find((a) => a.startsWith("--property=Environment=")).slice("--property=Environment=".length);
    const env = Object.fromEntries(envLine.split(" ").map((kv) => kv.split("=")));
    const child = spawn(process.execPath, [path.join(root, "main.js")], { cwd: root, stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, APPMAGE_APP_SOCKET: socket, APPMAGE_APP_ID: scoped.id, APPMAGE_APP_VERSION: "1", APPMAGE_APP_DATA: scoped.dataFolder, APPMAGE_NETWORK: env.APPMAGE_NETWORK } });
    children.push(child);
    for (let i = 0; i < 200 && !(await stat(socket).catch(() => null)); i++) await wait(10);
    return { code: 0, stdout: "", stderr: "" };
  };
  const fetchImpl = async (url) => reply(200, `site ${new URL(url).hostname}`);
  const host = new AppBackendHost({ resolveApp: async (id) => (id === scoped.id ? scoped : null), runtimeDir: dir, stateDir: path.join(dir, "state"), exec,
    onRequest: async (a, op, args) => { if (op === "net.fetch") return brokerFetch(a, args, { fetchImpl, lookup: publicLookup }); throw Object.assign(new Error("no"), { code: "NOT_ALLOWED" }); } });
  const allowed = await host.call(scoped.id, "get", { url: "https://api.example.org/v1" });
  assert.deepEqual(allowed.result, { status: 200, body: "site api.example.org", url: "https://api.example.org/v1" });
  const refused = await host.call(scoped.id, "get", { url: "https://other.example.net/" });
  assert.equal(refused.result.error, "NETWORK_NOT_ALLOWED");
});

test("DNS rebinding: the broker connects to the address it checked, never a second lookup", async () => {
  const scoped = app(["network:api.example.org"], ["network:api.example.org"]);
  let lookups = 0;
  // A name whose first answer is public and every later answer is the machine itself.
  const rebinding = async () => { lookups += 1; return [{ address: lookups === 1 ? "93.184.215.14" : "127.0.0.1", family: 4 }]; };
  const connected = [];
  // Behaves as a real client would: it connects where it is pinned, else resolves the name itself.
  const fetchImpl = async (url, init, pin) => {
    const address = pin?.address || (await rebinding(new URL(url).hostname))[0].address;
    connected.push(address);
    if (isInternalAddress(address)) return reply(200, "the OS gateway answered");
    return reply(200, "public site");
  };
  const out = await brokerFetch(scoped, { url: "https://api.example.org/x" }, { fetchImpl, lookup: rebinding });
  assert.deepEqual(connected, ["93.184.215.14"], "the request went to the checked public address");
  assert.equal(out.body, "public site");
  assert.equal(lookups, 1, "the name was resolved once, for the check");
});

test("pinnedHttpsFetch resolves every lookup to the pinned address and verifies TLS for the host name", async () => {
  let seen = null;
  const { EventEmitter } = await import("node:events");
  const { Readable } = await import("node:stream");
  const stub = (options, onResponse) => {
    seen = options;
    const answers = [];
    options.lookup("api.example.org", { all: true }, (_e, list) => answers.push(list[0].address));
    options.lookup("api.example.org", {}, (_e, address) => answers.push(address));
    options.lookup("api.example.org", (_e, address) => answers.push(address));
    seen.answers = answers;
    const req = new EventEmitter();
    req.end = () => {
      const res = Readable.from([Buffer.from("ok")]);
      Object.assign(res, { statusCode: 200, statusMessage: "OK", rawHeaders: ["Content-Type", "text/plain", "Set-Cookie", "a=b"] });
      onResponse(res);
    };
    return req;
  };
  const response = await pinnedHttpsFetch("https://api.example.org/p?q=1", { method: "GET", headers: { "x-k": "1" } }, { address: "93.184.215.14", family: 4 }, { requestImpl: stub });
  assert.deepEqual(seen.answers, ["93.184.215.14", "93.184.215.14", "93.184.215.14"]);
  assert.equal(seen.host, "api.example.org");
  assert.equal(seen.servername, "api.example.org", "TLS checks the certificate against the host name");
  assert.equal(seen.port, 443);
  assert.equal(seen.path, "/p?q=1");
  assert.equal(seen.headers.host, "api.example.org");
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "ok");
});
