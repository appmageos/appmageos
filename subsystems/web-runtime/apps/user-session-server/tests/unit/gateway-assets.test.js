import { localAccountFiles } from "../support/account-files.js";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AssetServer } from "../../src/gateway/AssetServer.js";
import { GatewayServer } from "../../src/gateway/GatewayServer.js";
import { SessionServer } from "../../src/session/SessionServer.js";

let root;
afterEach(async () => root && rm(root, { recursive: true, force: true }));

describe("gateway asset server", () => {
  test("a file is for its own origin: no answer invites another site to read it", async () => {
    const root = await mkdtemp(join(tmpdir(), "assets-origin-"));
    await writeFile(join(root, "app.js"), "x");
    for (const ownerUid of [null, process.getuid()]) {
      const assets = new AssetServer({ root, ownerUid });
      const first = await assets.serve("/app.js", new Request("http://local/app.js", { headers: { origin: "https://elsewhere.example" } }));
      const again = await assets.serve("/app.js", new Request("http://local/app.js", { headers: { "if-none-match": first.headers.get("etag") } }));
      expect([first.status, again.status]).toEqual([200, 304]);
      for (const response of [first, again]) expect([...response.headers.keys()].filter((name) => name.startsWith("access-control-"))).toEqual([]);
    }
  });

  test("serves known files and rejects traversal and escaping symlinks", async () => {
    root = await mkdtemp(join(tmpdir(), "appmage-assets-"));
    await mkdir(join(root, "public"));
    await writeFile(join(root, "public", "index.html"), "ready");
    await symlink("/etc/passwd", join(root, "public", "escape"));
    const assets = new AssetServer({ root: join(root, "public") });
    const request = new Request("http://local/");

    expect(await (await assets.serve("/", request)).text()).toBe("ready");
    expect(await assets.serve("/../etc/passwd", request)).toBeNull();
    expect(await assets.serve("/%2e%2e/etc/passwd", request)).toBeNull();
    expect(await assets.serve("/escape", request)).toBeNull();
  });

  // An app's signed image carries no dates, so an update can change a file and leave its size and date alone.
  for (const [kind, ownerUid] of [["an app's image", null], ["an account's own folder", process.getuid()]]) {
    test(`a file without a date is told apart by its content (${kind})`, async () => {
      root = await mkdtemp(join(tmpdir(), "appmage-assets-"));
      const file = join(root, "app.js");
      const put = async (text) => { await writeFile(file, text); await utimes(file, 0, 0); };
      const get = (tag) => new AssetServer({ root, ownerUid }).serve("/app.js", new Request("http://local/app.js", tag ? { headers: { "if-none-match": tag } } : {}));
      await put("export const version = 1;");
      const etag = (await get()).headers.get("etag");
      expect((await get(etag)).status).toBe(304);
      await put("export const version = 2;");
      const updated = await get(etag);
      expect(updated.status).toBe(200);
      expect(await updated.text()).toBe("export const version = 2;");
      // Too large to read for its tag: sent again each time.
      await truncate(file, 9 * 1024 * 1024); await utimes(file, 0, 0);
      const large = await get();
      expect(large.headers.get("etag")).toBeNull();
      expect((await large.bytes()).length).toBe(9 * 1024 * 1024);
    });
  }

  test("OS files may be kept and revalidated: no-cache with an ETag, a 304 when unchanged, a new ETag when changed", async () => {
    root = await mkdtemp(join(tmpdir(), "appmage-assets-"));
    await writeFile(join(root, "app.js"), "export const a = 1;");
    const assets = new AssetServer({ root });
    const first = await assets.serve("/app.js", new Request("http://local/app.js"));
    const cacheControl = first.headers.get("cache-control");
    expect(cacheControl).toBe("no-cache");
    expect(cacheControl).not.toContain("no-store");
    const etag = first.headers.get("etag");
    expect(etag).toBeTruthy();
    const again = await assets.serve("/app.js", new Request("http://local/app.js", { headers: { "if-none-match": etag } }));
    expect(again.status).toBe(304);
    await writeFile(join(root, "app.js"), "export const a = 22;");
    const changed = await assets.serve("/app.js", new Request("http://local/app.js", { headers: { "if-none-match": etag } }));
    expect(changed.status).toBe(200);
    expect(changed.headers.get("etag")).not.toBe(etag);
  });
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

function expectInert(response, type) {
  expect(response.headers.get("content-type")).toBe(type);
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  const policy = response.headers.get("content-security-policy") || "";
  expect(policy).toStartWith("sandbox;");
  expect(policy).toContain("default-src 'none'");
}

describe("every route says what it returns", () => {
  const sessionWith = (record, handler) => {
    const server = new SessionServer({ authenticate: async () => ({ userId: "1000", appId: "org.appmage.DesktopShell" }) });
    const files = server.appServer.getFileServer();
    files.registerHandler("/route", record, handler);
    return { server, files };
  };

  test("a route without a record is not registered", () => {
    const { files } = sessionWith({ access: "session", bytes: "system" }, () => {});
    expect(() => files.registerHandler("/bare", () => {})).toThrow("needs a record");
    expect(() => files.registerHandler("/half", { access: "session" }, () => {})).toThrow("needs a record");
    expect(() => files.registerHandler("/who", { access: "anyone", bytes: "user" }, () => {})).toThrow("needs a record");
    expect(() => files.registerHandler("/word", { access: "session", bytes: "mine" }, () => {})).toThrow("needs a record");
  });

  test("bytes the system did not write are data, whatever their file is called", async () => {
    root = await mkdtemp(join(tmpdir(), "appmage-assets-"));
    for (const name of ["page.html", "code.js", "drawing.svg"]) await writeFile(join(root, name), "<svg xmlns='http://www.w3.org/2000/svg'><script>1</script></svg>");
    await writeFile(join(root, "picture.html"), PNG);
    for (const bytes of ["user", "remote"]) {
      const { server } = sessionWith({ access: "session", bytes }, (req, res) => res.sendFile(join(root, req.query.name)));
      for (const name of ["page.html", "code.js", "drawing.svg"]) expectInert(await server.fetch(new Request(`http://localhost/route?name=${name}`)), "application/octet-stream");
      expectInert(await server.fetch(new Request("http://localhost/route?name=picture.html")), "image/png");
      const part = await server.fetch(new Request("http://localhost/route?name=picture.html", { headers: { range: "bytes=0-3" } }));
      expect(part.status).toBe(206);
      expectInert(part, "image/png");
    }
  });

  test("a route keeps its own policy only when that is a sandbox without our origin", async () => {
    const policies = { "sandbox allow-scripts; default-src 'self'": true, "sandbox allow-scripts allow-same-origin": false, "default-src *": false };
    for (const [policy, kept] of Object.entries(policies)) {
      const { server } = sessionWith({ access: "link", bytes: "user" }, (_req, res) => res.set("Content-Security-Policy", policy).send("x"));
      const sent = (await server.fetch(new Request("http://localhost/route"))).headers.get("content-security-policy");
      expect(sent === policy).toBe(kept);
      expect(sent).toStartWith("sandbox");
    }
  });

  test("the system's own files keep their type and stay usable as modules", async () => {
    root = await mkdtemp(join(tmpdir(), "appmage-assets-"));
    await writeFile(join(root, "app.js"), "export const a = 1;");
    const { server } = sessionWith({ access: "session", bytes: "system" }, (_req, res) => res.sendFile(join(root, "app.js")));
    const response = await server.fetch(new Request("http://localhost/route"));
    expect(response.headers.get("content-type")).toContain("javascript");
    expect(response.headers.get("content-security-policy")).toBeNull();
  });

  test("a system page has its headers under every path it answers to; a module does not need them", async () => {
    root = await mkdtemp(join(tmpdir(), "appmage-assets-"));
    await writeFile(join(root, "index.html"), "<p>page</p>");
    await writeFile(join(root, "app.js"), "export {};");
    const gateway = new GatewayServer({ coreAssets: root, loginAssets: root, registry: { list: () => [] }, sessions: {} });
    const get = (pathname, headers) => gateway.fetch(new Request(`http://localhost:7070${pathname}`, { headers }), null);
    for (const pathname of ["/desktop", "/index.html"]) {
      const page = await get(pathname);
      expect(page.status).toBe(200);
      const kept = await get(pathname, { "if-none-match": page.headers.get("etag") });
      expect(kept.status).toBe(304);
      for (const response of [page, kept]) {
        expect(response.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
        expect(response.headers.get("x-frame-options")).toBe("SAMEORIGIN");
      }
    }
    expect((await get("/app.js")).headers.get("x-frame-options")).toBeNull();
  });

  test("received chat files are data with the type of their bytes; Experience projects are not on the system host", async () => {
    root = await mkdtemp(join(tmpdir(), "appmage-assets-"));
    const me = process.getuid();
    await mkdir(join(root, "appmage", "chat", "media"), { recursive: true });
    await writeFile(join(root, "appmage", "chat", "media", "a.jpg"), PNG);
    const project = join(root, "appmage", "experience", "projects", "p");
    await mkdir(project, { recursive: true });
    await writeFile(join(project, "index.html"), "<h1>project</h1>");
    const gateway = new GatewayServer({ coreAssets: root, loginAssets: root, registry: { list: () => [] },
      sessions: { resolve: async () => ({ uid: me }) }, accountFiles: localAccountFiles({ dataHome: root, uid: me }) });
    gateway.callerUid = async () => me;
    const get = (pathname) => gateway.fetch(new Request(`http://localhost:7070${pathname}`), null);
    const media = await get("/api/chat/media/a.jpg");
    expectInert(media, "image/png");
    expect(Buffer.from(await media.arrayBuffer())).toEqual(PNG);
    await mkdir(join(root, "appmage", "contacts", "blobs", "photos"), { recursive: true });
    await writeFile(join(root, "appmage", "contacts", "blobs", "photos", "a.jpg"), PNG);
    const picture = await get("/api/contacts/photo/a.jpg");
    expectInert(picture, "image/png");
    expect(Buffer.from(await picture.arrayBuffer())).toEqual(PNG);
    expect((await get("/api/contacts/photo/..%2Fa.jpg")).status).toBe(404);
    expect((await get("/experience-project/p/index.html")).status).toBe(404);
  });
});
