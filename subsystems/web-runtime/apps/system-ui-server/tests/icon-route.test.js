// The icon route: what may be asked for, and what is sent (AGENTS.md, "A route that returns a file declares it").
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import IconService from "../src/server/services/IconService.js";
import { fetchRemoteImage, REMOTE_IMAGE_MAX_BYTES } from "../src/server/helpers/remote-image.js";

const SVG = '<?xml version="1.0"?><!-- made by hand --><svg xmlns="http://www.w3.org/2000/svg"/>';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

async function fixture(t, { apps = [], fetchImage } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "appmage-icon-route-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const theme = path.join(root, "icons");
  const cache = path.join(root, "cache");
  await mkdir(path.join(theme, "hicolor"), { recursive: true });
  await mkdir(cache);
  const service = Object.assign(Object.create(IconService.prototype), {
    iconCache: new Map(), pendingIcons: new Map(), missingIcons: new Map(), webIconCacheDir: cache, iconThemes: [], iconPaths: [theme],
    fetchImage: fetchImage || (async () => { throw new Error("offline"); }),
    appServer: { getService: async () => ({ getApps: async () => apps }) },
  });
  Object.defineProperty(service, "log", { value: { info() {}, warn() {}, debug() {}, error() {} } });
  const ask = async (name) => {
    const sent = { headers: {}, file: null, status: 200 };
    const res = { set(key, value) { sent.headers[key] = value; return res; }, status(code) { sent.status = code; return res; }, send() { return res; }, sendFile(file) { sent.file = file; } };
    await service.sendIcon(name, res);
    return sent;
  };
  return { root, theme, cache, service, ask };
}

test("a file is sent only from an icon folder or a registered app's own entry, and only when it is a picture", async (t) => {
  const apps = [];
  const { root, theme, service, ask } = await fixture(t, { apps });
  const good = path.join(theme, "hicolor", "water.svg");
  await writeFile(good, SVG);
  assert.deepEqual([(await ask(good)).file, (await ask(good)).headers["Content-Type"]], [good, "image/svg+xml"]);

  const outside = path.join(root, "photo.png");
  await writeFile(outside, PNG);
  await writeFile(path.join(root, "notes.txt"), "private");
  await symlink(outside, path.join(theme, "hicolor", "link.png"));
  for (const name of [outside, path.join(root, "notes.txt"), path.join(theme, "..", "photo.png"), path.join(theme, "hicolor", "link.png"), "/etc/hostname"]) {
    assert.equal((await ask(name)).file, null, name);
  }
  // A Flatpak export is a link into the app's own folder.
  const flatpak = path.join(root, "flatpak");
  await mkdir(path.join(flatpak, "exports/share/icons"), { recursive: true });
  await mkdir(path.join(flatpak, "app"));
  await writeFile(path.join(flatpak, "app/chrome.png"), PNG);
  const exported = path.join(flatpak, "exports/share/icons/chrome.png");
  await symlink("../../../app/chrome.png", exported);
  assert.equal((await ask(exported)).file, null);
  service.iconPaths.push(path.join(flatpak, "exports/share/icons"));
  assert.equal((await ask(exported)).file, exported);

  apps.push({ id: "local.test.Photo", icon: outside });
  assert.deepEqual([(await ask(outside)).file, (await ask(outside)).headers["Content-Type"]], [outside, "image/png"]);

  const page = path.join(theme, "hicolor", "page.svg");
  await writeFile(page, "<!doctype html><script>1</script>");
  assert.equal((await ask(page)).file, null, "not a picture, whatever its name");
});

test("a website's icon is kept and sent by what its bytes are", async (t) => {
  const { cache, ask } = await fixture(t, { fetchImage: async (url) => { if (url.endsWith("page.png")) throw new Error("not a picture"); return { bytes: PNG, type: "image/png" }; } });
  const sent = await ask("https://apps.example/icon.html");
  assert.equal(path.dirname(sent.file), cache);
  assert.equal(path.extname(sent.file), ".png");
  assert.equal(sent.headers["Content-Type"], "image/png");
  assert.equal((await ask("https://apps.example/page.png")).file, null);
});

test("pictures are fetched over https from public addresses only, bounded, and only when they are pictures", async () => {
  const hosts = { "apps.example": "93.184.216.34", "inside.example": "192.168.1.10", "self.example": "127.0.0.1", "six.example": "::1" };
  const asked = [];
  const pages = {
    "https://apps.example/icon.png": () => new Response(PNG),
    "https://apps.example/page.png": () => new Response("<html></html>", { headers: { "content-type": "image/png" } }),
    "https://apps.example/moved": () => new Response(null, { status: 302, headers: { location: "https://inside.example/icon.png" } }),
    "https://apps.example/plain": () => new Response(null, { status: 302, headers: { location: "http://apps.example/icon.png" } }),
    "https://apps.example/huge.png": () => new Response(Buffer.concat([PNG, Buffer.alloc(REMOTE_IMAGE_MAX_BYTES)])),
  };
  const options = {
    lookup: async (host) => [{ address: hosts[host] || host, family: 4 }],
    fetchImpl: async (url, _init, pin) => { asked.push([url, pin.address]); return pages[url]?.() ?? new Response(PNG); },
  };
  assert.equal((await fetchRemoteImage("https://apps.example/icon.png", options)).type, "image/png");
  assert.deepEqual(asked, [["https://apps.example/icon.png", "93.184.216.34"]], "connected to the address that was checked");
  for (const url of ["http://apps.example/icon.png", "https://inside.example/a.png", "https://self.example/a.png", "https://six.example/a.png",
    "https://apps.example/page.png", "https://apps.example/moved", "https://apps.example/plain", "https://apps.example/huge.png"]) {
    await assert.rejects(fetchRemoteImage(url, options), undefined, url);
  }
  assert.ok(asked.every(([, address]) => address === "93.184.216.34"), "nothing on this computer or the local network was contacted");
});
