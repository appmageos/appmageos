// subsystems/web-runtime/apps/system-ui-server/tests/codex-app-server-adapter.test.js
// Tests OpenAI Codex adapter streaming turn execution and approval events.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import fs from "fs";
import path from "path";
import os from "os";
import { spawn } from "child_process";
import { CodexCliAdapter } from "../src/server/ai/runtimes/CodexCliAdapter.js";
import { BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";
import { AgentPermissionService } from "../src/server/ai/permissions/AgentPermissionService.js";

describe("OpenAI Codex Streaming Turn & Approval Events", () => {
  let tempBase;
  let adapter;
  let permService;
  let mockCodexScript;
  let boxCalls;

  beforeEach(async () => {
    tempBase = await fs.promises.mkdtemp(path.join(os.tmpdir(), "appmage-codex-test-"));
    const profileDirs = {
      base: path.join(tempBase, "profile"),
      home: path.join(tempBase, "profile/home"),
      config: path.join(tempBase, "profile/config"),
      data: path.join(tempBase, "profile/data"),
      cache: path.join(tempBase, "profile/cache"),
      vendor: path.join(tempBase, "profile/codex")
    };

    for (const d of Object.values(profileDirs)) {
      await fs.promises.mkdir(d, { recursive: true });
    }

    permService = new AgentPermissionService(null, {
      policyOf: async () => ({ profile: BUILT_IN_PROFILES[0] }), homeOf: () => os.homedir(), approvalsPath: path.join(tempBase, "approvals.json") });

    // Create a mock codex executable
    mockCodexScript = path.join(tempBase, "mock-codex.js");
    const scriptContent = `#!${process.execPath}
const readline = require('readline');
if (process.argv[2] === 'login' && process.argv[3] === 'status') {
  process.stdout.write('Logged in to OpenAI Codex as developer@appmage.online\\n');
  process.exit(0);
}

// Simulate streaming agent turn
process.stdout.write(JSON.stringify({ type: 'chunk', text: 'Preparing codebase modification.\\n', session_id: 'codex-turn-777' }) + '\\n');

// Simulate approval request
// TASK-605: a command the Default profile asks about (git status now runs without asking).
process.stdout.write(JSON.stringify({ type: 'approval_request', id: 'codex_appr_1', command: 'git commit -am wip', description: 'Commit work in progress' }) + '\\n');

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  try {
    const msg = JSON.parse(line);
    if (msg.type === 'approval_response') {
      if (msg.decision === 'allow') {
        process.stdout.write(JSON.stringify({ type: 'chunk', text: 'Working tree is clean.' }) + '\\n');
      } else {
        process.stdout.write(JSON.stringify({ type: 'chunk', text: 'Command was denied.' }) + '\\n');
      }
      process.exit(0);
    }
  } catch {}
});
`;
    await fs.promises.writeFile(mockCodexScript, scriptContent, { mode: 0o755 });

    // b8719495: a managed CLI runs only in its account's Box (podman exec). The Box command is
    // built and checked as in production; a stand-in for podman runs the mock CLI with the rest.
    boxCalls = [];
    adapter = new CodexCliAdapter(null, {
      accountId: "acc_test_codex",
      permissionService: permService,
      boxArguments: async (cwd) => { boxCalls.push(cwd); return ["--remote=false", "exec", "-i", "cli-box"]; },
      spawn: (program, argv, options) => {
        expect(program).toBe("/usr/bin/podman");
        expect(argv.slice(0, 4)).toEqual(["--remote=false", "exec", "-i", "cli-box"]);
        return spawn(mockCodexScript, argv.slice(4), options);
      }
    });
    adapter.assertMayStart = async () => {}; // where it may start: runtime-permissions.test.js
  });

  afterEach(async () => {
    if (tempBase && fs.existsSync(tempBase)) {
      await fs.promises.rm(tempBase, { recursive: true, force: true });
    }
  });

  // b8719495: the status command's exit code decides (0 connected, 1 unauthenticated); no vendor output is returned.
  it("verifyAuth reads the status command's exit code in the Box", async () => {
    const auth = await adapter.verifyAuth();
    expect(auth).toEqual({ authenticated: true, status: "connected" });
    expect(boxCalls).toEqual([undefined]);
    await fs.promises.writeFile(mockCodexScript, `#!${process.execPath}\nprocess.exit(1);\n`, { mode: 0o755 });
    expect(await adapter.verifyAuth()).toEqual({ authenticated: false, status: "unauthenticated" });
  });

  it("refuses to run without a Box", async () => {
    const bare = new CodexCliAdapter(null, { accountId: "acc_test_codex", permissionService: permService });
    await expect(bare.spawnProcess(["login", "status"])).rejects.toThrow("Managed CLI Box required");
    expect(await bare.verifyAuth()).toEqual({ authenticated: false, status: "error" });
  });

  it("executeTurn streams chunks and resolves approval flow", async () => {
    const deltas = [];
    const turnPromise = adapter.executeTurn({
      threadId: "codex-thread-1",
      prompt: "Check git status",
      cwd: tempBase,
      onTextDelta: (d) => deltas.push(d)
    });

    // Wait for the pending approval: a fixed 80 ms lost the race to the mock CLI's start-up
    // (a fresh runtime process) on a loaded machine.
    let pending = null;
    for (const deadline = Date.now() + 5000; !pending && Date.now() < deadline;) {
      await new Promise((r) => setTimeout(r, 20));
      pending = permService.findPendingApprovalByThread("codex-thread-1");
    }
    expect(pending).toBeDefined();
    expect(pending.toolName).toBe("run_shell_command");
    expect(pending.args.command).toBe("git commit -am wip");

    await permService.resolveApprovalDecision(pending.id, true);

    const result = await turnPromise;
    expect(result.type).toBe("message");
    expect(result.content).toContain("Preparing codebase modification.");
    expect(result.content).toContain("Working tree is clean.");
    expect(result.runtimeSessionId).toBe("codex-turn-777");
    expect(boxCalls).toEqual([tempBase]);
  });
});
