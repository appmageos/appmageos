import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AssetServer, NO_STORE } from "../../src/gateway/AssetServer.js";
import { GatewayServer } from "../../src/gateway/GatewayServer.js";
import { UserDataHomes } from "../../src/gateway/UserDataHomes.js";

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
    const gateway = new GatewayServer({ coreAssets: "/tmp/unused-assets", loginAssets: "/tmp/unused-assets", registry: {},
      sessions: { resolve: async () => ({ uid: 1000 }) }, proxy: async () => new Response(""),
      userDataHomes: new UserDataHomes({ resolve: async (uid) => fakeDirs(uid) }) });
    const fromGateway = await gateway.experienceProjectsServerFor(new Request("http://local/"));
    expect(fromGateway.cacheControl).toBe(NO_STORE);
    await makeProjectsRoot();
    const assets = new AssetServer({ root, cacheControl: fromGateway.cacheControl });
    const res = await assets.serve("/default/src/entrypoints/factory-conveyor.js", new Request("http://local/"));
    expect(res.headers.get("cache-control")).toContain("no-store");
    // Cache-busting for a reload is the runtime host's own ?generation=N
    // query param (ModuleRegistry, sdk/module-loader.js) -- this header is
    // the second, HTTP-layer half of "never serve stale": even an
    // intermediate cache that ignored the query string must still be told
    // not to retain this response.
  });
});

describe("Experience project root is resolved per requesting user", () => {
  async function gatewayWith(sessions, homes = {}) {
    const { GatewayServer } = await import("../../src/gateway/GatewayServer.js");
    const gateway = Object.create(GatewayServer.prototype);
    gateway.sessions = sessions;
    gateway.experienceProjectsAssetsByUid = new Map();
    gateway.userDataHomes = new UserDataHomes({ resolve: async (uid) => fakeDirs(uid, homes) });
    return gateway;
  }

  test("uses the resolved identity's uid, not a hardcoded 1000", async () => {
    const gateway = await gatewayWith({ resolve: async () => ({ uid: 953 }) });
    const server = await gateway.experienceProjectsServerFor(new Request("http://local/"));
    expect(server.root).toBe("/store/953/data/appmage/experience/projects");
  });

  test("uses the person's home data folder from the resolver, and refuses a closed home", async () => {
    const open = await gatewayWith({ resolve: async () => ({ uid: 60100 }) }, { 60100: { active: true } });
    expect((await open.experienceProjectsServerFor(new Request("http://local/"))).root).toBe("/home/u60100/.local/share/appmage/experience/projects");
    const closed = await gatewayWith({ resolve: async () => ({ uid: 60100 }) }, { 60100: { active: false } });
    await expect(closed.experienceProjectsServerFor(new Request("http://local/"))).rejects.toThrow();
  });

  test("refuses (fails closed) when identity cannot be resolved -- no default user", async () => {
    const gateway = await gatewayWith({ resolve: async () => { throw new Error("no session"); } });
    await expect(gateway.experienceProjectsServerFor(new Request("http://local/"))).rejects.toThrow();
    expect(gateway.experienceProjectsAssetsByUid.size).toBe(0);
  });

  test("refuses a non-integer uid rather than interpolating it into a path", async () => {
    for (const uid of ["../../etc", "1000; rm", "", "1e3", "0x10", -1, 1.5, undefined, null, false, [], {}]) {
      const gateway = await gatewayWith({ resolve: async () => ({ uid }) });
      await expect(gateway.experienceProjectsServerFor(new Request("http://local/"))).rejects.toThrow();
      expect(gateway.experienceProjectsAssetsByUid.size).toBe(0);
    }
  });

  test("accepts a numeric-string uid", async () => {
    const gateway = await gatewayWith({ resolve: async () => ({ uid: "953" }) });
    const server = await gateway.experienceProjectsServerFor(new Request("http://local/"));
    expect(server.root).toContain("/store/953/");
  });

  test("caches one AssetServer per uid", async () => {
    const gateway = await gatewayWith({ resolve: async () => ({ uid: 953 }) });
    const a = await gateway.experienceProjectsServerFor(new Request("http://local/"));
    const b = await gateway.experienceProjectsServerFor(new Request("http://local/"));
    expect(a).toBe(b);
  });
});
