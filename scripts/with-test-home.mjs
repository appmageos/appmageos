#!/usr/bin/env node
// Runs one command with a home folder of its own (lib/test-home.mjs): for test programs that load no preload, such as
// Python's and the shell's. Its exit code is the command's.
//
//   node scripts/with-test-home.mjs python3 -m unittest tests.test_smart_cards
import { spawn } from "node:child_process";
import { withTestHome } from "./lib/test-home.mjs";

const [program, ...args] = process.argv.slice(2);
if (!program) { process.stderr.write("usage: with-test-home.mjs <program> [arguments...]\n"); process.exit(2); }
process.exitCode = await withTestHome((env) => new Promise((resolve) => {
  const child = spawn(program, args, { stdio: "inherit", env });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
  child.on("error", (error) => { process.stderr.write(`with-test-home: ${error.message}\n`); resolve(127); });
  child.on("exit", (status) => resolve(status ?? 1));
}));
