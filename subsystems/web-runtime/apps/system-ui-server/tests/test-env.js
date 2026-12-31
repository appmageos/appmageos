// Loaded before a test that runs in Node (node --import ./tests/test-env.js --test ...): a home of its own, then the loader.
import "../../../../../scripts/lib/test-home-preload.mjs";
import { register } from "node:module";

// Browser root absolute imports, and RPC sources with decorators. Bun needs no loader for them; in Node a loader
// that cannot start must fail the run, or tests that need it stop before they check anything.
if (!globalThis.Bun) register("./esm-loader-hook.js", import.meta.url);
else try { register("./esm-loader-hook.js", import.meta.url); } catch {}
