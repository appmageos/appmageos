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

// Register custom ESM resolver hook for browser root absolute imports
try {
  register("./esm-loader-hook.js", import.meta.url);
} catch {}

process.once("exit", () => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

