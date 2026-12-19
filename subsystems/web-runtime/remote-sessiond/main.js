#!/usr/bin/env bun
import { spawn } from "child_process";
import path from "path";

function parseArgs(argv) {
  const args = [];
  for (let i = 2; i < argv.length; i++) args.push(argv[i]);
  return args;
}

const workerPath = path.join(import.meta.dir, "media_worker.py");
const child = spawn("/usr/bin/python3", [workerPath, ...parseArgs(process.argv)], {
  stdio: "inherit",
  env: {
    ...process.env,
    GST_DEBUG: process.env.GST_DEBUG || "2",
  },
});

const forward = signal => {
  if (!child.killed) child.kill(signal);
};

process.on("SIGTERM", () => forward("SIGTERM"));
process.on("SIGINT", () => forward("SIGINT"));

child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 1);
});
