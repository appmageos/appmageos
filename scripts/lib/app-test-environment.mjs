import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

// Applies to the test child only; never repurpose HOME or mutate the harness's
// environment. Every run owns one unique directory and cleans up only that root.
export async function withAppTestEnvironment(run, inherited = process.env) {
  const root = await mkdtemp(path.join(tmpdir(), "appmage-package-test-"));
  try {
    const env = { ...inherited, APPMAGE_TEST_ENV: "1" };
    for (const [key, directory] of Object.entries({ XDG_CONFIG_HOME: "config", XDG_DATA_HOME: "data", XDG_CACHE_HOME: "cache", XDG_RUNTIME_DIR: "runtime" })) {
      env[key] = path.join(root, directory);
      await mkdir(env[key], { mode: 0o700 });
    }
    return await run(env);
  } finally { await rm(root, { recursive: true, force: true }); }
}
