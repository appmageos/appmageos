import fs from "fs";
import os from "os";
import path from "path";

// Every Node test process receives isolated XDG roots before application
// modules are imported. This prevents provider tests from reading or writing a
// developer's real Online Accounts, Mail, Contacts, Chat, or bridge state.
const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), `appmage-system-ui-test-${process.pid}-`));
process.env.APPMAGE_TEST_ENV = "1";
process.env.XDG_CONFIG_HOME = path.join(testRoot, "config");
process.env.XDG_DATA_HOME = path.join(testRoot, "data");
process.env.XDG_CACHE_HOME = path.join(testRoot, "cache");
process.env.XDG_RUNTIME_DIR = path.join(testRoot, "runtime");

import { register } from "node:module";

// Browser root absolute imports, and RPC sources with decorators. Bun needs no loader for them; in Node a loader
// that cannot start must fail the run, or tests that need it stop before they check anything.
if (!globalThis.Bun) register("./esm-loader-hook.js", import.meta.url);
else try { register("./esm-loader-hook.js", import.meta.url); } catch {}

process.once("exit", () => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

