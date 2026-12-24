// subsystems/web-runtime/apps/system-ui-server/tests/claude-mcp-permission-bridge.test.js
// Tests Claude Code adapter streaming turn execution and permission bridge.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import fs from "fs";
import path from "path";
import os from "os";
import { spawn } from "child_process";
import { ClaudeCodeAdapter } from "../src/server/ai/runtimes/ClaudeCodeAdapter.js";
import { BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";
import { AgentPermissionService } from "../src/server/ai/permissions/AgentPermissionService.js";

describe("Claude Code Streaming Turn & Permission Bridge", () => {
  let tempBase;
  let adapter;
  let permService;
  let mockClaudeScript;
  let boxCalls;

  beforeEach(async () => {
    tempBase = await fs.promises.mkdtemp(path.join(os.tmpdir(), "appmage-claude-test-"));
    const profileDirs = {
      base: path.join(tempBase, "profile"),
      home: path.join(tempBase, "profile/home"),
      config: path.join(tempBase, "profile/config"),
      data: path.join(tempBase, "profile/data"),
      cache: path.join(tempBase, "profile/cache"),
      vendor: path.join(tempBase, "profile/claude")
    };

    for (const d of Object.values(profileDirs)) {
      await fs.promises.mkdir(d, { recursive: true });
    }

    permService = new AgentPermissionService(null, {
      policyOf: async () => ({ profile: BUILT_IN_PROFILES[0] }), homeOf: () => os.homedir(), approvalsPath: path.join(tempBase, "approvals.json") });

    // Create a mock executable that outputs NDJSON stream and responds to permission prompt
    mockClaudeScript = path.join(tempBase, "mock-claude.js");
    const scriptContent = `#!${process.execPath}
const readline = require('readline');
if (process.argv[2] === 'auth' && process.argv[3] === 'status') {
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' }) + '\\n');
  process.exit(0);
}

// Simulate streaming agent turn
process.stdout.write(JSON.stringify({ type: 'text_delta', delta: { text: 'I am analyzing the repository.\\n' }, session_id: 'claude-sess-999' }) + '\\n');

// Simulate tool permission prompt
process.stdout.write(JSON.stringify({ type: 'tool_use', id: 'call_123', tool: 'run_shell_command', input: { command: 'touch notes.txt' } }) + '\\n');

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  try {
    const msg = JSON.parse(line);
    if (msg.type === 'permission_response') {
      if (msg.approved) {
        process.stdout.write(JSON.stringify({ type: 'text_delta', delta: { text: 'Tool executed successfully.' } }) + '\\n');
      } else {
        process.stdout.write(JSON.stringify({ type: 'text_delta', delta: { text: 'Tool was refused.' } }) + '\\n');
      }
      process.exit(0);
    }
  } catch {}
});
`;
    await fs.promises.writeFile(mockClaudeScript, scriptContent, { mode: 0o755 });

    // b8719495: a managed CLI runs only in its account's Box (podman exec). The Box command is
    // built and checked as in production; a stand-in for podman runs the mock CLI with the rest.
    boxCalls = [];
    adapter = new ClaudeCodeAdapter(null, {
      accountId: "acc_test_claude",
      permissionService: permService,
      boxArguments: async (cwd) => { boxCalls.push(cwd); return ["--remote=false", "exec", "-i", "cli-box"]; },
      spawn: (program, argv, options) => {
        expect(program).toBe("/usr/bin/podman");
        expect(argv.slice(0, 4)).toEqual(["--remote=false", "exec", "-i", "cli-box"]);
        return spawn(mockClaudeScript, argv.slice(4), options);
      }
    });
    adapter.assertMayStart = async () => {}; // where it may start: runtime-permissions.test.js
  });

  afterEach(async () => {
    if (tempBase && fs.existsSync(tempBase)) {
      await fs.promises.rm(tempBase, { recursive: true, force: true });
    }
  });

  // b8719495: the status command's exit code decides; its JSON (account, auth method) never reaches account callers.
  it("verifyAuth reads the status command's exit code in the Box and returns no vendor details", async () => {
    const auth = await adapter.verifyAuth();
    expect(auth).toEqual({ authenticated: true, status: "connected" });
    expect(auth.authMethod).toBeUndefined();
    expect(boxCalls).toEqual([undefined]);
    await fs.promises.writeFile(mockClaudeScript, `#!${process.execPath}\nprocess.exit(1);\n`, { mode: 0o755 });
    expect(await adapter.verifyAuth()).toEqual({ authenticated: false, status: "unauthenticated" });
  });

  it("executeTurn streams deltas, intercepts permission request, and resumes upon approval", async () => {
    const deltas = [];
    const turnPromise = adapter.executeTurn({
      threadId: "test-thread",
      prompt: "List files in repo",
      cwd: tempBase,
      onTextDelta: (d) => deltas.push(d)
    });

    // Wait for the pending approval: a fixed 80 ms lost the race to the mock CLI's start-up
    // (a fresh runtime process) on a loaded machine.
    let pending = null;
    for (const deadline = Date.now() + 5000; !pending && Date.now() < deadline;) {
      await new Promise((r) => setTimeout(r, 20));
      pending = permService.findPendingApprovalByThread("test-thread");
    }
    expect(pending).toBeDefined();
    expect(pending.toolName).toBe("run_shell_command");
    expect(pending.args.command).toBe("touch notes.txt");

    // Resolve approval
    await permService.resolveApprovalDecision(pending.id, true);

    const result = await turnPromise;
    expect(result.type).toBe("message");
    expect(result.content).toContain("I am analyzing the repository.");
    expect(result.content).toContain("Tool executed successfully.");
    expect(result.runtimeSessionId).toBe("claude-sess-999");
    expect(boxCalls).toEqual([tempBase]);
  });
});
