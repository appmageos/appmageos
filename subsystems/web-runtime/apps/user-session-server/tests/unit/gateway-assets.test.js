import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AssetServer } from "../../src/gateway/AssetServer.js";

let root;
afterEach(async () => root && rm(root, { recursive: true, force: true }));

describe("gateway asset server", () => {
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
