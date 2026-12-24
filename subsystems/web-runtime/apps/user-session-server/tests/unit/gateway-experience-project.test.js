import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AssetServer, NO_STORE } from "../../src/gateway/AssetServer.js";
import { GatewayServer } from "../../src/gateway/GatewayServer.js";
import { localAccountFiles } from "../support/account-files.js";

// Phase 5 item 3: the editable-project GatewayServer route
// (`this.experienceProjectsAssets`, `/experience-project/` in
// GatewayServer.js's fetch()) became critical infrastructure once
// createSession started depending on it to load a REAL user-editable
// project's entrypoint scripts (see ExperienceRuntimeService.js's
// computeProjectUrlBase). It's the exact same AssetServer mechanism
// gateway-assets.test.js already proves safe generically -- this file
// exercises it against a fixture SHAPED like a real Experience project
// (nested src/entrypoints/, an escaping symlink placed where a project's
// own files would be) rather than reusing that (different) synthetic
// fixture, since the reuse-existing-security-model instruction means this
// should prove the SAME guarantee holds for this specific shape, not
// invent a second one.

let root;
afterEach(async () => root && rm(root, { recursive: true, force: true }));

async function makeProjectsRoot() {
  root = await mkdtemp(join(tmpdir(), "appmage-experience-projects-"));
  const projectDir = join(root, "default");
  await mkdir(join(projectDir, "src", "entrypoints"), { recursive: true });
  await writeFile(join(projectDir, "src", "entrypoints", "factory-conveyor.js"), "window.__appmageEntryPointClass = class {};");
  await writeFile(join(projectDir, "experience.yaml"), "template:\n  id: test\n");
  // An attacker-controlled or accidentally-created symlink INSIDE a
  // project pointing outside the projects root -- must never be servable,
  // the same guarantee gateway-assets.test.js proves for a plain escape.
  await symlink("/etc/passwd", join(projectDir, "src", "entrypoints", "escape.js"));
  return new AssetServer({ root });
}

// The resolver's answer (appmage_user_dirs.py): a person's data in their home, others in the /var store.
function fakeDirs(uid, homes = {}) {
  const home = homes[uid];
  return home
    ? { class: "human", layout: "home", homeActive: home.active, data: `/home/u${uid}/.local/share` }
    : { class: "system", layout: "var", homeActive: null, data: `/store/${uid}/data` };
}

describe("Experience editable-project asset serving", () => {
  test("serves a real entrypoint script with the correct JS content-type", async () => {
    const assets = await makeProjectsRoot();
    const res = await assets.serve("/default/src/entrypoints/factory-conveyor.js", new Request("http://local/"));
    expect(res).not.toBeNull();
    expect(res.headers.get("content-type")).toContain("text/javascript");
    expect(await res.text()).toContain("__appmageEntryPointClass");
  });

  test("rejects a plain '../' escape out of the projects root", async () => {
    const assets = await makeProjectsRoot();
    expect(await assets.serve("/default/../../etc/passwd", new Request("http://local/"))).toBeNull();
    expect(await assets.serve("/../etc/passwd", new Request("http://local/"))).toBeNull();
  });

  test("rejects a URL-encoded '../' escape", async () => {
    const assets = await makeProjectsRoot();
    expect(await assets.serve("/default/%2e%2e/%2e%2e/etc/passwd", new Request("http://local/"))).toBeNull();
    expect(await assets.serve("/%2e%2e%2fetc%2fpasswd", new Request("http://local/"))).toBeNull();
  });

  test("rejects a symlink inside a project that escapes the projects root", async () => {
    const assets = await makeProjectsRoot();
    expect(await assets.serve("/default/src/entrypoints/escape.js", new Request("http://local/"))).toBeNull();
  });

  test("returns null (never throws) for a nonexistent project directory", async () => {
    const assets = await makeProjectsRoot();
    expect(await assets.serve("/does-not-exist/src/entrypoints/main.js", new Request("http://local/"))).toBeNull();
  });

  test("returns null (never throws) for a nonexistent module inside a real project", async () => {
    const assets = await makeProjectsRoot();
    expect(await assets.serve("/default/src/entrypoints/does-not-exist.js", new Request("http://local/"))).toBeNull();
  });

  test("returns null for a malformed percent-encoded path instead of throwing", async () => {
    const assets = await makeProjectsRoot();
    expect(await assets.serve("/default/%", new Request("http://local/"))).toBeNull();
  });

  test("serves with no-cache headers so a reloaded module is never served stale from a shared HTTP cache", async () => {
    // OS assets are revalidated (no-cache + ETag) by default; the gateway's per-user
    // project server must keep refusing every cache.
    await makeProjectsRoot();
    const assets = new AssetServer({ root, cacheControl: NO_STORE });
    const res = await assets.serve("/default/src/entrypoints/factory-conveyor.js", new Request("http://local/"));
    expect(res.headers.get("cache-control")).toContain("no-store");
    // Cache-busting for a reload is the runtime host's own ?generation=N
    // query param (ModuleRegistry, sdk/module-loader.js) -- this header is
    // the second, HTTP-layer half of "never serve stale": even an
    // intermediate cache that ignored the query string must still be told
    // not to retain this response.
  });
});

describe("Experience projects are the calling account's own", () => {
  const me = process.getuid();
  async function gatewayWith(peerUid) {
    await makeProjectsRoot();
    const home = await mkdtemp(join(tmpdir(), "appmage-own-projects-"));
    await mkdir(join(home, "appmage", "experience", "projects", "p"), { recursive: true });
    await writeFile(join(home, "appmage", "experience", "projects", "p", "main.js"), "export {}");
    const asked = [];
    const files = localAccountFiles({ dataHome: home, uid: me });
    const gateway = new GatewayServer({ coreAssets: home, loginAssets: home, registry: {}, sessions: {}, peerUid,
      accountFiles: { serve: (uid, ...rest) => { asked.push(uid); return files.serve(uid, ...rest); }, apps: async () => [] } });
    const get = () => gateway.fetch(new Request("http://experience.localhost:7070/experience-project/p/main.js", { headers: { "sec-fetch-site": "same-origin" } }), null);
    return { get, asked };
  }

  test("they come from the session of the uid the kernel names, never cached", async () => {
    const { get, asked } = await gatewayWith(async () => me);
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(asked).toEqual([me]);
  });

  test("a caller that cannot be named is refused; there is no default account", async () => {
    for (const peer of [async () => null, async () => { throw new Error("no table"); }, async () => "1e3", async () => 0, async () => -1, async () => 1.5]) {
      const { get, asked } = await gatewayWith(peer);
      expect((await get()).status).toBe(403);
      expect(asked).toEqual([]);
    }
  });
});
