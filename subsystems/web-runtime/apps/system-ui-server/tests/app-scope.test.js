// 2026-12-08: an AppBuilder app (Brimlight, Omnix) serves the app, its website and its
// docs from one server; the app window must show only the app and open the rest in the browser.
//   - a manifest names its scope (start_url, scope, scope_exclude, sign_in, open_external) and the
//     install check refuses a malformed one;
//   - a site without those fields is found through the `app_scope` member of the web manifest
//     its page links (AppBuilder publishes one), same origin only;
//   - launching a web app sends the shell the normalised scope and opens its start page when the
//     site's root is its website.
// The navigation rule itself is in the shell (shell/src/app_scope.rs, cargo tests there).
import test from "node:test";
import assert from "node:assert/strict";
import { checkManifest } from "../src/server/creations/AppPackages.js";
import { checkScopeFields, discoverScope, manifestLink, manifestScope, normalizeScope, pathMatches } from "../src/server/creations/AppScope.js";
import DesktopAppRegistryService from "../src/server/services/DesktopAppRegistryService.js";

const WEB = { schemaVersion: 1, id: "local.test.Brim", kind: "web", name: "Brim", url: "https://brim.example.org/", permissions: [] };
const APPBUILDER = { start_url: "/entry", scope: ["/entry", "/app", "/user", "/admin", "/auth"], scope_exclude: ["/entry/docs"], sign_in: ["https://sso.example.com/saml"], open_external: "browser" };

test("the manifest's scope fields are checked at install", () => {
  assert.deepEqual(checkManifest({ ...WEB, ...APPBUILDER }).errors, []);
  assert.deepEqual(checkManifest({ ...WEB, scope: "/entry" }).errors, [], "one prefix as a string");
  const bad = (fields) => checkManifest({ ...WEB, ...fields }).errors.join(" ");
  assert.match(bad({ start_url: "https://evil.example.com/entry" }), /start_url/u, "another site's page is not this app's start");
  assert.match(bad({ scope: ["entry"] }), /scope:/u, "a prefix starts with /");
  assert.match(bad({ scope: ["/entry?x"] }), /scope:/u, "no query in a prefix");
  assert.match(bad({ scope_exclude: "/docs " }), /scope_exclude/u);
  assert.match(bad({ sign_in: ["http://sso.example.com/"] }), /sign_in/u, "sign-in pages are https");
  assert.match(bad({ open_external: "tab" }), /open_external/u);
  assert.deepEqual(checkScopeFields({ url: WEB.url }), []);
});

test("an installed web app carries its scope to the registry", async () => {
  assert.deepEqual(manifestScope({ ...WEB, scope: "/entry" }), { scope: "/entry" });
  assert.equal(manifestScope(WEB), null);
});

test("prefixes match on path boundaries", () => {
  assert.ok(pathMatches("/entry", "/entry"));
  assert.ok(pathMatches("/entry/", "/entry"));
  assert.ok(pathMatches("/entry", "/entry/a"));
  assert.ok(!pathMatches("/entry", "/entryway"));
  assert.ok(pathMatches("/", "/anything"));
});

test("the normalised scope opens the start page when the site's root is its website", () => {
  const { scope, url } = normalizeScope(APPBUILDER, "https://brim.example.org/");
  assert.equal(url, "https://brim.example.org/entry");
  assert.deepEqual(scope, { include: APPBUILDER.scope, exclude: ["/entry/docs"], signIn: ["https://sso.example.com/saml"], openExternal: "browser" });
  assert.equal(normalizeScope(APPBUILDER, "https://brim.example.org/entry/projects?x=1").url, "https://brim.example.org/entry/projects?x=1", "an in-scope url is kept");
  assert.deepEqual(normalizeScope(null, "https://notes.example.org/").scope.include, ["/"], "no fields: the whole origin");
  assert.equal(normalizeScope({ start_url: "https://evil.example.com/" , scope: "/x" }, "https://notes.example.org/").url, "https://notes.example.org/x", "another origin's start_url is ignored: the first app path");
  assert.equal(normalizeScope({ open_external: "deny" }, "https://k.example.org/").scope.openExternal, "deny");
  assert.equal(normalizeScope({ scope: ["/app"] }, "https://k.example.org/").url, "https://k.example.org/app", "no start_url: the first app path, never a page that leaves");
});

/** A stand-in site: `pages` maps URLs to [status, body]. */
function site(pages) {
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(url);
    const [status, body] = pages[url] || [404, ""];
    return { ok: status === 200, status, url, text: async () => body };
  };
  return { fetchImpl, asked };
}

test("a site's own scope comes from the app_scope member of its web manifest", async () => {
  assert.equal(manifestLink('<head><link rel="icon" href="/f.ico"><link href="/site.webmanifest" rel="manifest"></head>', "https://brim.example.org/"), "https://brim.example.org/site.webmanifest");
  assert.equal(manifestLink("<link rel=manifest href=m.json>", "https://brim.example.org/a/"), "https://brim.example.org/a/m.json");
  const brim = site({
    "https://brim.example.org/": [200, '<html><link rel="manifest" href="/site.webmanifest"></html>'],
    "https://brim.example.org/site.webmanifest": [200, JSON.stringify({ name: "Brim", scope: "/", start_url: "/entry/login", app_scope: APPBUILDER })],
  });
  assert.deepEqual(await discoverScope("https://brim.example.org/", { fetchImpl: brim.fetchImpl }), APPBUILDER);

  const plain = site({ "https://p.example.org/": [200, '<link rel="manifest" href="/m.json">'], "https://p.example.org/m.json": [200, JSON.stringify({ scope: "/" })] });
  assert.equal(await discoverScope("https://p.example.org/", { fetchImpl: plain.fetchImpl }), null, "a W3C scope alone says nothing about the website");

  const foreign = site({ "https://f.example.org/": [200, '<link rel="manifest" href="https://cdn.example.net/m.json">'] });
  assert.equal(await discoverScope("https://f.example.org/", { fetchImpl: foreign.fetchImpl }), null);
  assert.deepEqual(foreign.asked, ["https://f.example.org/"], "another origin's manifest is never fetched");

  const broken = site({ "https://b.example.org/": [200, '<link rel="manifest" href="/m.json">'], "https://b.example.org/m.json": [200, JSON.stringify({ app_scope: { scope: ["nope"] } })] });
  assert.equal(await discoverScope("https://b.example.org/", { fetchImpl: broken.fetchImpl }), null, "a malformed app_scope is ignored");
});

const answer = (status, body, headers = {}) => new Response(body, { status, headers });
const pages = (table) => { const asked = []; return { asked, fetchImpl: async (url) => { asked.push(String(url)); return table[String(url)]?.() || answer(404, ""); } }; };

test("a site that answers from another address is judged by the address that answered", async () => {
  const { vettedFetch } = await import("../src/server/helpers/vetted-fetch.js");
  const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
  const { fetchImpl } = pages({
    "https://notes.example.org/": () => answer(301, null, { location: "https://notes.example.org/app/" }),
    "https://notes.example.org/app/": () => answer(200, '<link rel="manifest" href="m.json">'),
    "https://notes.example.org/app/m.json": () => answer(200, JSON.stringify({ app_scope: { scope: ["/app"] } })),
  });
  const load = (url, init) => vettedFetch(url, init, { lookup, fetchImpl });
  const page = await load("https://notes.example.org/");
  assert.equal(page.url, "https://notes.example.org/app/");
  assert.equal(page.redirected, true);
  assert.equal((await load("https://notes.example.org/app/")).redirected, false);
  assert.deepEqual((await discoverScope("https://notes.example.org/", { fetchImpl: load }))?.scope, ["/app"], "the manifest's link is read from there");
});

test("a device of the home network is reached at the address that is allowed", async () => {
  const { vetAddress } = await import("../src/server/helpers/vetted-fetch.js");
  const at = (...addresses) => async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  for (const list of [["fe80::1", "192.168.1.20"], ["192.168.1.20", "169.254.3.4"]]) assert.equal((await vetAddress("http://box.local/", { reach: "network", lookup: at(...list) })).pin.address, "192.168.1.20");
  const refused = [["box.local", "network", ["fe80::1"]], ["box.local", "network", ["192.168.1.20", "127.0.0.1"]], ["box.local", "public", ["93.184.216.34", "fe80::1"]], ["box.example.org", "network", ["192.168.1.20", "fe80::1"]], ["box.example.org", "public", ["93.184.216.34", "192.168.1.20"]]];
  for (const [host, reach, list] of refused) await assert.rejects(vetAddress(`http://${host}/`, { reach, lookup: at(...list) }), /local or private/u, `${host} ${list}`);
});

test("an app the person installed from this machine keeps its scope and window options; no other does", async () => {
  const http = await import("node:http");
  const { installedLocalOrigin } = await import("../src/server/creations/AppScope.js");
  const asked = [];
  const listen = (body) => new Promise((done) => { const server = http.createServer((req, res) => { asked.push(`${server.address().port}${req.url}`); body(req, res); }); server.listen(0, "127.0.0.1", () => done(server)); });
  const other = await listen((req, res) => res.end("other"));
  const own = await listen((req, res) => {
    if (req.url === "/away") { res.writeHead(302, { location: `http://127.0.0.1:${other.address().port}/` }); res.end(); } else if (req.url === "/m.json") res.end(JSON.stringify({ app_scope: { scope: ["/app"] } })); else res.end('<link rel="manifest" href="/m.json">');
  });
  try {
    const url = `http://127.0.0.1:${own.address().port}/`;
    const app = { id: "local.sample.Notes", name: "Notes", launchMode: "web", url, userInstalled: true, trust: "side-loaded" };
    const registry = Object.create(DesktopAppRegistryService.prototype);
    registry.appServer = { getService: async () => null };
    registry.log = { info() {}, warn() {}, error() {} };
    registry.appScopeOverride = async () => null;
    for (const change of [{ trust: "store" }, { userInstalled: false }, { trust: undefined }]) {
      assert.equal(installedLocalOrigin({ ...app, ...change }), null);
      assert.deepEqual((await registry.webAppScope({ ...app, ...change })).scope.include, ["/"]);
    }
    assert.deepEqual(asked, [], "nothing on this machine was asked for them");
    assert.deepEqual((await registry.webAppScope(app)).scope.include, ["/app"], "asked although another app at this address was not");
    assert.equal(installedLocalOrigin({ ...app, url: "https://notes.example.org/" }), null);
    await registry.webAppScope({ ...app, id: "local.sample.Away", url: `${url}away` });
    assert.ok(!asked.some((entry) => entry.startsWith(String(other.address().port))), "a redirect to another port of this machine is not followed");
  } finally { own.close(); other.close(); }
});

test("launching a web app sends the shell its scope and start page", async () => {
  const emitted = [];
  const registry = Object.create(DesktopAppRegistryService.prototype);
  registry.appServer = { getService: async () => null, io: { emit: (event, data) => emitted.push({ event, data }) } };
  registry.log = { info() {}, warn() {}, error() {} };
  const apps = [
    { id: "local.test.Brim", name: "Brim", icon: "globe", launchMode: "web", url: "https://brim.example.org/", scope: APPBUILDER },
    { id: "local.test.Notes", name: "Notes", icon: "globe", launchMode: "web", url: "https://notes.example.org/" },
  ];
  registry.getApps = async () => apps;
  registry.noteRecentFile = () => {};
  // A site that names no scope: the whole origin (discovery answers nothing here).
  registry.webScopeCache = new Map([["https://notes.example.org/", { at: Date.now(), fields: null }]]);
  await registry.launchApp("local.test.Brim");
  await registry.launchApp("local.test.Notes");
  assert.equal(emitted[0].data.url, "https://brim.example.org/entry");
  assert.deepEqual(emitted[0].data.scope.include, APPBUILDER.scope);
  assert.deepEqual(emitted[0].data.scope.exclude, ["/entry/docs"]);
  assert.equal(emitted[1].data.url, "https://notes.example.org/");
  assert.deepEqual(emitted[1].data.scope.include, ["/"]);
});

test("the person's own scope record opens a site that publishes none on its app (Omnix, 2026-12-08)", async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const home = await mkdtemp(path.join(os.tmpdir(), "app-scope-home-"));
  const previous = process.env.XDG_DATA_HOME;
  delete process.env.XDG_DATA_HOME;
  try {
    await mkdir(path.join(home, ".local/share/appmage"), { recursive: true });
    await writeFile(path.join(home, ".local/share/appmage/app-scopes.json"), JSON.stringify({
      "app.omnix.app": { start_url: "/entry/login", scope: ["/entry", "/app", "/user", "/admin", "/auth"] },
      "local.test.Bad": { scope: ["nope"] },
    }));
    const emitted = [];
    const registry = Object.create(DesktopAppRegistryService.prototype);
    registry.appServer = { getService: async () => null, io: { emit: (event, data) => emitted.push(data) } };
    registry.log = { info() {}, warn() {}, error() {} };
    registry.findSessionUser = () => ({ home });
    registry.noteRecentFile = () => {};
    registry.webScopeCache = new Map([["https://bad.example.org/", { at: Date.now(), fields: null }]]);
    registry.getApps = async () => [
      { id: "app.omnix.app", name: "Omnix", launchMode: "web", url: "https://omnix.appmage.online" },
      { id: "local.test.Bad", name: "Bad", launchMode: "web", url: "https://bad.example.org/" },
    ];
    await registry.launchApp("app.omnix.app");
    await registry.launchApp("local.test.Bad");
    assert.equal(emitted[0].url, "https://omnix.appmage.online/entry/login", "opens on the app, not the marketing site");
    assert.deepEqual(emitted[0].scope.include, ["/entry", "/app", "/user", "/admin", "/auth"]);
    assert.deepEqual(emitted[1].scope.include, ["/"], "a malformed record is ignored");
  } finally {
    if (previous !== undefined) process.env.XDG_DATA_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});
