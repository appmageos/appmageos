import { test, expect } from "bun:test";
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import path from "node:path";
import { GatewayServer } from "../../src/gateway/GatewayServer.js";
test("Installed client/SDK code bootstraps without authentication, never private package code", async () => {
  const root = await mkdtemp("/tmp/appmage-gateway-package-test-");
  const apps = path.join(root, "apps"), app = path.join(apps, "calculator");
  try {
    for (const directory of ["src/client", "src/server", "docs"]) await mkdir(path.join(app, directory), { recursive: true });
    await mkdir(path.join(root, "packages/app-sdk/src/client"), { recursive: true });
    await writeFile(path.join(app, "src/client/app.js"), "export const app = true;");
    await writeFile(path.join(app, "src/server/private.js"), "private");
    await writeFile(path.join(root, "packages/app-sdk/src/client/index.js"), "export const sdk = true;");
    await writeFile(path.join(root, "packages/app-sdk/src/client/appearance.js"), "export const appearance = true;");
    await writeFile(path.join(root, "packages/app-sdk/src/client/private.js"), "private");
    await symlink(path.join(app, "src/server/private.js"), path.join(root, "packages/app-sdk/src/client/leak.js"));
    await writeFile(path.join(root, "packages/app-sdk/package.json"), JSON.stringify({ exports: {
      ".": { browser: "./src/client/index.js", default: "./index.js" },
      "./appearance": { browser: "./src/client/appearance.js", default: "./appearance.js" },
      "./leak": { browser: "./src/client/leak.js" },
      "./server": "./src/server/index.js"
    } }));
    await symlink(path.join(app, "src/server/private.js"), path.join(app, "src/client/escape.js"));
    let authenticated = 0;
    const gateway = new GatewayServer({ coreAssets: path.join(app, "src/client"), appsRoot: apps,
      applicationPackages: [{ package: "calculator" }], sessions: { async resolve() { authenticated++; throw new Error("Not authenticated"); } } });
    const appResponse = await gateway.fetch(new Request("http://localhost:7070/app-packages/calculator/src/client/app.js"));
    expect(appResponse.status).toBe(200); expect(await appResponse.text()).toBe("export const app = true;");
    const sdk = await gateway.fetch(new Request("http://localhost:7070/app-sdk/index.js"));
    expect(sdk.status).toBe(200); expect(await sdk.text()).toBe("export const sdk = true;");
    const appearance = await gateway.fetch(new Request("http://localhost:7070/app-sdk/appearance"));
    expect(appearance.status).toBe(200); expect(await appearance.text()).toBe("export const appearance = true;");
    for (const suffix of ["private.js", "appearance.js", "server", "package.json", "src/client/private.js", "leak"])
      expect((await gateway.fetch(new Request(`http://localhost:7070/app-sdk/${suffix}`))).status).toBe(404);
    for (const suffix of ["src/server/private.js", "src/client/escape.js", "docs/index.md", "src/client/%2e%2e/%2e%2e/src/server/private.js"]) {
      const response = await gateway.fetch(new Request(`http://localhost:7070/app-packages/calculator/${suffix}`));
      expect(response.status).toBe(404);
    }
    expect((await gateway.fetch(new Request("http://localhost:7070/app-packages/unknown/src/client/app.js"))).status).toBe(404);
    expect(authenticated).toBe(0);
  } finally { await rm(root, { recursive: true, force: true }); }
});
