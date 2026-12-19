// subsystems/web-runtime/apps/system-ui-server/tests/cli-workspace-security.test.js
// Tests workspace directory validation and escape prevention in CLI adapters.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import fs from "fs";
import path from "path";
import os from "os";
import { BaseCliAdapter } from "../src/server/ai/runtimes/BaseCliAdapter.js";

describe("CLI Workspace Directory Security", () => {
  let tempBase;
  let userHome;
  let adapter;

  beforeEach(async () => {
    tempBase = await fs.promises.mkdtemp(path.join(os.tmpdir(), "appmage-cwd-test-"));
    userHome = path.join(tempBase, "home/user");
    await fs.promises.mkdir(userHome, { recursive: true });

    adapter = new BaseCliAdapter(null, {
      accountId: "test-acc",
      providerId: "claude-code"
    });
  });

  afterEach(async () => {
    if (tempBase && fs.existsSync(tempBase)) {
      await fs.promises.rm(tempBase, { recursive: true, force: true });
    }
  });

  it("validates and resolves legitimate project subdirectories", async () => {
    const projectDir = path.join(userHome, "projects/my-app");
    await fs.promises.mkdir(projectDir, { recursive: true });

    const resolved = await adapter.validateProjectCwd(projectDir, userHome);
    expect(resolved).toBe(projectDir);

    const relativeResolved = await adapter.validateProjectCwd("~/projects/my-app", userHome);
    expect(relativeResolved).toBe(projectDir);
  });

  it("throws for non-existent working directories", async () => {
    await expect(adapter.validateProjectCwd(path.join(userHome, "does-not-exist"), userHome)).rejects.toThrow(/does not exist/);
  });

  it("throws when target path is a file rather than a directory", async () => {
    const filePath = path.join(userHome, "file.txt");
    await fs.promises.writeFile(filePath, "hello");

    await expect(adapter.validateProjectCwd(filePath, userHome)).rejects.toThrow(/not a directory/);
  });
});
