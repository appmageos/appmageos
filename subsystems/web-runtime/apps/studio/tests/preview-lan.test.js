import { test, expect } from "bun:test";
import { mkdtemp, stat, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PreviewLinks } from "../src/server/services/PreviewLinks.js";
import { PreviewLan, lanAddresses, parseLanPath, byteRange } from "../src/server/services/PreviewLan.js";

async function store(now = () => Date.now()) {
  const dir = await mkdtemp(path.join(tmpdir(), "links-"));
  return new PreviewLinks({ file: path.join(dir, "state", "preview-links.json"), now });
}

test("a link is scoped to one document, expires, can be revoked, and only its hash is kept (0600)", async () => {
  let clock = Date.parse("2026-12-10T12:00:00Z");
  const links = await store(() => clock);
  const { token, link } = await links.create({ project: "showcase", days: 7 });
  expect(token).toMatch(/^[A-Za-z0-9_-]{32}$/);
  expect(await links.resolve(token)).toEqual({ project: "showcase", format: null, tier: "final", quality: "540p", lan: false, id: link.id });
  const raw = await readFile(links.file, "utf8");
  expect(raw).not.toContain(token);
  expect((await stat(links.file)).mode & 0o777).toBe(0o600);
  expect(await links.resolve(`${token.slice(0, -1)}A`)).toBe(null);  // a different token
  expect(await links.resolve("short")).toBe(null);                     // malformed
  clock += 8 * 86_400_000;
  expect(await links.resolve(token)).toBe(null);                       // expired
  clock -= 8 * 86_400_000;
  await links.revoke(link.id);
  expect(await links.resolve(token)).toBe(null);                       // revoked
  expect((await links.list())[0].active).toBe(false);
  const long = await links.create({ project: "p", days: 365 });
  expect(Date.parse(long.link.expiresAt) - clock).toBe(30 * 86_400_000); // capped at 30 days
});

test("the LAN listener stays off unless a live LAN link exists or the setting is on", async () => {
  const links = await store();
  const lan = new PreviewLan({ links, live: { resolve: async () => null } });
  expect(await lan.reconcile({ addresses: ["127.0.0.1"] })).toBe(null);
  await links.create({ project: "p" }); // not for the LAN
  expect(await lan.reconcile({ addresses: ["127.0.0.1"] })).toBe(null);
  await links.setLan({ port: 0 }); // an ephemeral port: no clash with other tests or a running Studio
  const { link } = await links.create({ project: "p", lan: true });
  const where = await lan.reconcile({ addresses: ["127.0.0.1"] });
  expect(where.address).toBe("127.0.0.1");
  await links.revoke(link.id);
  expect(await lan.reconcile({ addresses: ["127.0.0.1"] })).toBe(null); // the last LAN link revoked: closed
  expect(await lan.reconcile({ addresses: [] })).toBe(null);
});

test("over the LAN only preview files of live links are served; everything else is refused", async () => {
  const links = await store();
  const dir = path.dirname(links.file);
  await links.setLan({ port: 0 }); // an ephemeral port, known once listening (reconcile resolves after listen)
  const media = path.join(await mkdtemp(path.join(tmpdir(), "m-")), "p.mp4");
  await writeFile(media, Buffer.alloc(5000, 7));
  const live = { resolve: async (spec, rel) => (spec.project !== "showcase" ? null
    : rel === "index.html" ? { text: "<html>player</html>", type: "text/html; charset=utf-8" }
    : rel === "plan.json" ? { json: { planKey: "k" } }
    : rel === "proxies/p.mp4" ? { file: media } : null) };
  const lan = new PreviewLan({ links, live });
  const ok = await links.create({ project: "showcase", lan: true });
  const plain = await links.create({ project: "showcase" });           // not made for the LAN
  const gone = await links.create({ project: "showcase", lan: true });
  await links.revoke(gone.link.id);
  const where = await lan.reconcile({ addresses: ["127.0.0.1"] });
  const base = `http://127.0.0.1:${where.port}`;
  const get = (p, init) => fetch(base + p, init);
  try {
    expect((await get(`/p/${ok.token}/index.html`)).status).toBe(200);
    expect(await (await get(`/p/${ok.token}/plan.json`)).json()).toEqual({ planKey: "k" });
    const part = await get(`/p/${ok.token}/proxies/p.mp4`, { headers: { Range: "bytes=10-19" } });
    expect(part.status).toBe(206);
    expect((await part.arrayBuffer()).byteLength).toBe(10);
    const etag = part.headers.get("etag");
    expect(etag).toMatch(/^"[0-9a-z]+-[0-9a-z]+"$/); // a strong validator: browsers cache ranges only with one
    expect((await get(`/p/${ok.token}/proxies/p.mp4`, { headers: { "If-None-Match": etag } })).status).toBe(304);
    expect((await get(`/p/${ok.token}/proxies/p.mp4`, { headers: { Range: "bytes=0-9", "If-Range": "\"stale\"" } })).status).toBe(200);
    for (const p of ["/", "/rpc", "/api/studio/preview/x/plan.json", `/p/${ok.token}`, `/p/${ok.token}/`, `/p/${ok.token}/takes/raw.mp4`,
      `/p/${ok.token}/%2e%2e/secret`, `/p/${plain.token}/index.html`, `/p/${gone.token}/index.html`, "/p/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/index.html", "/p/bad/index.html"])
      expect([p, (await get(p)).status]).toEqual([p, 404]);
    expect((await get(`/p/${ok.token}/index.html`, { method: "POST", body: "x" })).status).toBe(405);
    await links.setLan({ on: true });
    expect((await get(`/p/${plain.token}/index.html`)).status).toBe(200); // the setting opens every live link
    for (let i = 0; i < 40; i++) await get("/p/bad/x");
    expect((await get(`/p/${ok.token}/index.html`)).status).toBe(429);   // repeated misses are slowed down
  } finally { await lan.stop(); }
  expect(dir).toBeTruthy();
});

test("LAN helpers: private IPv4 only, strict paths and ranges", () => {
  expect(lanAddresses({ lo: [{ family: "IPv4", address: "127.0.0.1", internal: true }], wlan0: [{ family: "IPv4", address: "192.168.1.42", internal: false }, { family: "IPv6", address: "fe80::1", internal: false }], wan: [{ family: "IPv4", address: "8.8.8.8", internal: false }] }))
    .toEqual(["192.168.1.42"]);
  expect(parseLanPath("/p/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/a/b.js")).toEqual({ token: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", relative: "a/b.js" });
  expect(parseLanPath("/p/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/../x")).toBe(null);
  expect(byteRange("bytes=0-", 100)).toEqual({ start: 0, end: 99 });
  expect(byteRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
  expect(byteRange("bytes=200-", 100)).toBe("invalid");
  expect(byteRange(undefined, 100)).toBe(null);
});
