import { test, expect, describe } from "bun:test";
import { spawn } from "node:child_process";
import path from "node:path";

describe("os-cfg machines CLI Tree & Option Verification", () => {
  // Independent of the working directory, and of whether `bun` is on PATH.
  const cliPath = path.resolve(import.meta.dir, "../src/bin/os-cfg.js");

  function runCli(args) {
    return new Promise((resolve) => {
      const proc = spawn(process.execPath, [cliPath, ...args], {
        env: { ...process.env, PATH: process.env.PATH }
      });
      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", d => { stdout += d.toString(); });
      proc.stderr.on("data", d => { stderr += d.toString(); });
      proc.on("close", code => {
        resolve({ code, stdout, stderr });
      });
    });
  }

  test("1. 'os-cfg machines --help' documents all subcommands and parameters", async () => {
    const res = await runCli(["machines", "--help"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("MACHINES ENVIRONMENT");
    expect(res.stdout).toContain("MACHINES WORKLOAD");
    expect(res.stdout).toContain("MACHINES COMPONENT");
    expect(res.stdout).toContain("MACHINES BLUEPRINT");
    expect(res.stdout).toContain("MACHINES IMAGE");
    expect(res.stdout).toContain("MACHINES OPERATION");
  });

  test("2. Environment command options are recognized", async () => {
    const res = await runCli(["machines", "environment", "--help"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("machines environment list");
    expect(res.stdout).toContain("machines environment create");
    expect(res.stdout).toContain("machines environment inspect");
    expect(res.stdout).toContain("machines environment delete");
  });

  test("3. Workload command options are recognized", async () => {
    const res = await runCli(["machines", "workload", "--help"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("machines workload list");
    expect(res.stdout).toContain("machines workload create");
    expect(res.stdout).toContain("machines workload start");
    expect(res.stdout).toContain("machines workload stop");
    expect(res.stdout).toContain("machines workload export");
  });

  test("4. Blueprint and Image subcommands are recognized", async () => {
    const bpRes = await runCli(["machines", "blueprint", "--help"]);
    expect(bpRes.code).toBe(0);
    expect(bpRes.stdout).toContain("machines blueprint apply");

    const imgRes = await runCli(["machines", "image", "--help"]);
    expect(imgRes.code).toBe(0);
    expect(imgRes.stdout).toContain("machines image pull");
  });
});
