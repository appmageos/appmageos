// subsystems/web-runtime/apps/system-ui-server/src/server/ai/runtimes/CodexCliAdapter.js
// Multi-account adapter for OpenAI Codex CLI runtime.

import readline from "readline";
import { BaseCliAdapter } from "./BaseCliAdapter.js";

export class CodexCliAdapter extends BaseCliAdapter {
  constructor(appServer, options = {}) {
    super(appServer, {
      ...options,
      providerId: "codex-cli"
    });
  }

  static statusArgs = ["login", "status"];

  async startAuthSession({ deviceAuth = false, withApiKey = false } = {}) {
    const args = ["login"];
    if (deviceAuth) args.push("--device-auth");
    if (withApiKey) args.push("--with-api-key");

    const proc = await this.spawnProcess(args);
    return {
      pid: proc.pid,
      accountId: this.accountId,
      providerId: this.providerId
    };
  }

  async executeTurn({ threadId, prompt, cwd, signal, runtimeSessionId = null, onTextDelta, onToolActivity }) {
    const validatedCwd = await this.validateProjectCwd(cwd);

    // Codex non-interactive streaming agent loop with sandbox
    const args = [
      "exec",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "-s", "workspace-write",
      "-C", "."
    ];

    if (runtimeSessionId) {
      args.push("--resume", runtimeSessionId);
    }

    const proc = await this.spawnProcess(args, {
      projectCwd: cwd ? validatedCwd : undefined
    });

    let fullText = "";
    let capturedSessionId = runtimeSessionId;

    if (signal) {
      signal.addEventListener("abort", () => {
        try { proc.kill("SIGTERM"); } catch {}
      });
    }

    // Pipe initial prompt via stream-json stdin
    const initialMessage = JSON.stringify({
      type: "user",
      prompt
    }) + "\n";
    proc.stdin.write(initialMessage);

    const rl = readline.createInterface({
      input: proc.stdout,
      crlfDelay: Infinity
    });

    for await (const line of rl) {
      if (signal?.aborted) break;
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("{")) continue;

      try {
        const event = JSON.parse(trimmed);

        if (event.thread_id || event.session_id) {
          capturedSessionId = event.thread_id || event.session_id;
        }

        if (event.type === "chunk" || event.type === "text_delta" || event.type === "token") {
          const delta = event.text || event.delta || event.content || "";
          if (delta) {
            fullText += delta;
            onTextDelta?.(delta);
          }
        }

        // Handle tool/command approval event
        if (event.type === "approval_request" || event.type === "command_request" || event.type === "file_diff") {
          const toolName = event.command ? "run_shell_command" : "write_file";
          const toolArgs = event.command ? { command: event.command } : { path: event.path, content: event.diff };
          const callId = event.id || `call_${Date.now()}`;

          if (this.permissionService) {
            const evalResult = await this.permissionService.evaluatePermissionRequest({
              threadId,
              toolName,
              args: toolArgs,
              scope: { homeDir: validatedCwd, threadId }
            });

            if (evalResult.decision === "approval") {
              await new Promise((resolveApproval) => {
                this.permissionService.createPendingApproval({
                  threadId,
                  toolName,
                  args: toolArgs,
                  description: event.description || `Codex requested to run ${toolName}`,
                  formattedInput: JSON.stringify(toolArgs, null, 2),
                  callId,
                  resumeCallback: (approved) => {
                    const responseMsg = JSON.stringify({
                      type: "approval_response",
                      id: callId,
                      decision: approved ? "allow" : "deny"
                    }) + "\n";
                    try { proc.stdin.write(responseMsg); } catch {}
                    resolveApproval(approved);
                  }
                });
              });
            } else if (evalResult.decision === "deny") {
              const responseMsg = JSON.stringify({
                type: "approval_response",
                id: callId,
                decision: "deny"
              }) + "\n";
              try { proc.stdin.write(responseMsg); } catch {}
            } else {
              // Auto-approved
              const responseMsg = JSON.stringify({
                type: "approval_response",
                id: callId,
                decision: "allow"
              }) + "\n";
              try { proc.stdin.write(responseMsg); } catch {}
            }
          }
        }
      } catch (err) {}
    }

    return new Promise((resolve, reject) => {
      proc.on("close", (code) => {
        if (signal?.aborted) {
          return resolve({
            type: "stopped",
            content: fullText,
            runtimeSessionId: capturedSessionId
          });
        }
        resolve({
          type: "message",
          content: fullText,
          runtimeSessionId: capturedSessionId,
          exitCode: code
        });
      });
      proc.on("error", reject);
    });
  }
}
