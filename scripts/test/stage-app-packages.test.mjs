import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, readlink, stat, symlink } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { stageApplicationPackages } from "../lib/stage-app-packages.mjs";
const exec = promisify(execFile), base = "subsystems/web-runtime";

async function fixture(t) {
  const root = await mkdtemp("/tmp/appmage-full-package-stage-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = {
    ".gitignore": "*.transpiled.mjs\nnode_modules/\n",
    [`${base}/apps/owned/app.json`]: JSON.stringify({ schemaVersion: 1, id: "org.appmage.Owned", name: "Owned", kind: "app",
      launch: { mode: "component", route: "/owned", layout: "src/client/owned-layout.js", component: { module: "src/client/components/Owned.js", export: "Owned" } },
      backend: { mode: "session" }, permissions: [], docs: "docs/index.md" }),
    [`${base}/apps/owned/package.json`]: JSON.stringify({ type: "module", dependencies: { "@appmage/app-sdk": "file:../../packages/app-sdk" } }),
    [`${base}/apps/owned/src/client/owned-layout.js`]: "throw new Error('must not execute layout');",
    [`${base}/apps/owned/src/client/components/Owned.js`]: "throw new Error('must not execute component');",
    [`${base}/apps/owned/docs/index.md`]: "# Owned\n",
    [`${base}/apps/owned/src/server/rpc/OwnedRpc.js`]: "import {BaseRpc,rpcMethod,z} from '@appmage/app-sdk/server'; export default class OwnedRpc extends BaseRpc { @rpcMethod({schema:z.object({}),description:'Owned read'}) async read() {return 'fresh';} }",
    [`${base}/packages/app-sdk/package.json`]: JSON.stringify({ type: "module", name: "@appmage/app-sdk" }),
    [`${base}/packages/app-sdk/src/server/public-entries.js`]: "export const marker = 'SDK';"
  };
  for (const [file, content] of Object.entries(files)) { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), content); }
  await exec("git", ["init", "-q", root]); await exec("git", ["-C", root, "add", "."]);
  return root;
}

test("full sync stages declared working-tree packages/SDK, fresh RPCs and bounded relative links", async t => {
  const root = await fixture(t), output = path.join(root, "stage");
  await writeFile(path.join(root, base, "apps/owned/src/server/rpc/OwnedRpc.js.transpiled.mjs"), "stale ignored bytes");
  const result = await stageApplicationPackages(root, output);
  assert.deepEqual(result.apps, ["owned"]); assert.deepEqual(result.sdks, ["app-sdk"]); assert.equal(result.compiled, 1);
  assert.match(await readFile(path.join(output, "apps/owned/src/server/rpc/OwnedRpc.js.transpiled.mjs"), "utf8"), /fresh/);
  assert.equal(await readFile(path.join(output, "packages/app-sdk/src/server/public-entries.js"), "utf8"), "export const marker = 'SDK';");
  assert.equal(await readlink(path.join(output, "apps/owned/node_modules/@appmage/app-sdk")), "../../../../packages/app-sdk");
  assert.deepEqual(await stageApplicationPackages(root, output), result);
});

test("unknown and escaped package inputs fail before a staged tree is created", async t => {
  const root = await fixture(t), output = path.join(root, "stage");
  const input = path.join(root, base, "apps/owned/docs/untracked.md");
  await writeFile(input, "Do not deploy undeclared work");
  await assert.rejects(stageApplicationPackages(root, output), /UNDECLARED_APP_PACKAGE_INPUTS/);
  await assert.rejects(stat(output), { code: "ENOENT" }); await rm(input);
  await symlink("/etc/passwd", input); await exec("git", ["-C", root, "add", input]);
  await assert.rejects(stageApplicationPackages(root, output), /APP_PACKAGE_INPUT_ESCAPE/);
  await assert.rejects(stat(output), { code: "ENOENT" });
});

test("normal and app-only sync stage packages before guest source changes through the same derived path", async () => {
  const source = await readFile(new URL("../sync-all.sh", import.meta.url), "utf8");
  assert.ok(source.indexOf('scripts/stage-app-packages.mjs') < source.indexOf('# Compile shell and pty-helper') + 200);
  assert.ok(source.indexOf('scripts/stage-app-packages.mjs') < source.indexOf('systemctl stop greetd'));
  assert.match(source, /for package_path in "\$APP_PACKAGES_STAGE"\/apps\/\*/);
  assert.match(source, /for package_path in "\$APP_PACKAGES_STAGE"\/packages\/\*/);
  assert.match(source, /trap '[^\n]+APP_PACKAGES_STAGE[^\n]+' EXIT/);
});
