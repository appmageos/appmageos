// Every registered secret or Assistant file is protected everywhere: the registry (helpers/user-data-paths.js)
// is what the sandbox, the file tools and the file index are built from.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { protectedStore, protectedStores } from "../src/server/helpers/user-data-paths.js";
import { hiddenPlaces, protectedAt } from "../src/server/ai/permissions/ProtectedPlaces.js";
import { buildSandboxPlan, within } from "../src/server/ai/sandbox/AgentSandbox.js";
import { BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";
import { checkAgentSelfPath } from "../src/server/ai/tools/AgentToolExclusions.js";
import { sessionEnrollmentPaths } from "../src/server/services/OSSupernet.js";
import { unclassifiedStores, unregisteredPlaces } from "../../../../../scripts/check-protected-places.mjs";

test("the sandbox hides every registered store, and keeps standing instructions read-only", async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "places-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home };
  for (const store of protectedStores()) {
    const place = protectedStore(store.name, [], env);
    if (path.extname(place)) { fs.mkdirSync(path.dirname(place), { recursive: true }); fs.writeFileSync(place, "x"); } else fs.mkdirSync(place, { recursive: true });
  }
  for (const profile of BUILT_IN_PROFILES) {
    const plan = await buildSandboxPlan({ profile, homeDir: home, workspace: home, readRoots: [home] });
    for (const store of protectedStores()) {
      const place = protectedStore(store.name, [], env);
      if (store.kind === "instructions") { if (plan.writable.some((root) => within(place, root))) assert.ok(plan.protectedPaths.includes(place), `${profile.id}: ${store.name}`); }
      else assert.ok(plan.hidden.some((hidden) => within(place, hidden.path)), `${profile.id}: ${store.name}`);
    }
  }
});

test("where the services write is where the registry looks", () => {
  const home = os.homedir();
  for (const file of Object.values(sessionEnrollmentPaths())) if (typeof file === "string") assert.equal(protectedAt(file, home)?.kind, "secret", file);
  for (const name of ["assistant-settings", "assistant-store", "saved-approvals", "keyring", "browser-profile"]) assert.ok(hiddenPlaces(home).some((hidden) => within(protectedStore(name), hidden)), name);
});

test("the Assistant's file tools never write a store that steers it", () => {
  const home = "/home/u";
  for (const store of protectedStores().filter((s) => s.kind === "assistant-control")) {
    const file = path.join(protectedStore(store.name, [], { HOME: home }), "x.json");
    assert.equal(checkAgentSelfPath(file, home).excluded, true, store.name);
  }
  assert.notEqual(checkAgentSelfPath(`${home}/Documents/x.json`, home)?.excluded, true);
});

test("the check finds a store that builds its own path", () => {
  assert.equal(unregisteredPlaces('const file = path.join(home, ".cache", "api-token.json");').length, 1);
  assert.equal(unregisteredPlaces('const key = `${dir}/signing.key`;').length, 1);
  assert.equal(unregisteredPlaces('const mine = path.join(home, ".config/desktop-config/ai-agent/x.json");').length, 1);
  for (const code of ['path.join(home, ".local", "session.json")', 'path.join(home, "auth.json")', 'path.join(dir, "refresh-token")', 'const f = `${dir}/refresh-token`;',
    'path.join(home, ".config", "desktop-config", "ai-agent")', 'path.join(\n  home,\n  ".config",\n  "desktop-config",\n  "ai",\n)']) assert.equal(unregisteredPlaces(code).length, 1, code);
  for (const code of ['path.join(dir, "memory.json")', 'path.join(dir, "voice-memory.json")', 'path.join(dir, "cookies.sqlite-wal")', 'path.join(dir, "cookies.sqlite-shm")', 'path.join(dir, "api-key")', 'path.join(dir, "keys.json")', 'const f = `${dir}/api_key`;',
    'path.join(userConfigDir, "ai-agent")', 'path.join(userConfigDir, "ai-agent", "workflows")', 'path.join(userConfigDir, "ai-agent/workflows")', 'path.join(\n  userConfigDir,\n  "ai-agent",\n)']) assert.equal(unregisteredPlaces(code).length, 1, code);
  assert.deepEqual(unregisteredPlaces('headers["x-api-key"] = key;\nopenPage({ tab: "ai-agent" });\nconst f = path.join(dir, "keyboard.json");'), [], "a header, a page of Settings and an ordinary file");
  assert.deepEqual(unregisteredPlaces('body = { grant_type: "refresh_token" };\nheaders["x-session-token"] = token;'), [], "a field of a request is no file");
  assert.deepEqual(unregisteredPlaces('const file = path.join(appmageStateDir(), "api-token.json");\n// protected-place: a vocabulary of a model\nconst v = "tokens.txt";'), []);
});

test("the check finds a store that nobody classified, in every language and way of writing it", () => {
  for (const code of ['this.dir = path.join(dataHome, "appmage", "diary");', 'const file = path.join(\n  process.env.XDG_DATA_HOME || path.join(home, ".local", "share"),\n  "appmage",\n  "diary",\n)',
    'const dir = `${home}/.config/appmage/diary`;', 'path.join(userCacheHome(), "appmage/diary/pages")', 'let dir = data_home.join("appmage/diary");', 'let dir = home.join("appmage").join("diary");', 'const file = path.join(dir, "appmage", "diary.json");',
    'ROOT = os.path.join(data_home, "appmage", "diary")', 'exec tool -db "$HOME/.cache/diary/db"', 'path.join(config.getCurrentUserConfigDir(user), "diary.json")', 'path.join(configDir, "diary", `${id}.json`)',
    'path.join(dataHome, "appmage", name)', '("data", "appmage/diary", True, ()),']) assert.equal(unclassifiedStores(code).length > 0, true, code);
  assert.equal(unclassifiedStores('path.join(config.getCurrentUserConfigDir(user), "window-memory.json")').length, 0, "a named file of the settings folder");
  assert.equal(unclassifiedStores('path.join(cacheHome, "appmage", "mail")').length, 1, "classified in one folder is not classified in another");
  for (const code of ['path.join(dataHome, "appmage", "mail", "mail.db")', 'path.join(home, ".local", "state", "appmage", "new.json")', 'path.join("/usr/share", "appmage", "x")', 'root.join("usr/lib/appmage/x.json")', 'path.join(process.env.XDG_RUNTIME_DIR, "appmage", "x.sock")',
    'await this.call("appmage/set-workspace", { x })', '// protected-place: a folder of the image, not of a person\npath.join(root, "appmage", name)', 'import { x } from "@appmage/app-sdk";']) assert.deepEqual(unclassifiedStores(code), [], code);
});
