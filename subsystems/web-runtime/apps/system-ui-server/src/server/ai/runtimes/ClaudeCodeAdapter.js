// subsystems/web-runtime/apps/system-ui-server/src/server/ai/runtimes/ClaudeCodeAdapter.js
// Multi-account adapter for Anthropic Claude Code CLI.

import readline from "readline";
import { BaseCliAdapter } from "./BaseCliAdapter.js";

export class ClaudeCodeAdapter extends BaseCliAdapter {
  constructor(appServer, options = {}) {
    super(appServer, {
      ...options,
      providerId: "claude-code"
    });
  }

  static statusArgs = ["auth", "status"];

  async startAuthSession({ email, consoleMode = false } = {}) {
    const args = ["auth", "login"];
    if (consoleMode) args.push("--console");
    if (email) args.push("--email", email);

    const proc = await this.spawnProcess(args);
    return {
      pid: proc.pid,
      accountId: this.accountId,
      providerId: this.providerId
    };
  }

  async executeTurn({ threadId, prompt, cwd, signal, runtimeSessionId = null, onTextDelta, onToolActivity }) {
    const validatedCwd = await this.validateProjectCwd(cwd);
    await this.assertMayStart(threadId, validatedCwd);
    
    // Command flags for non-interactive streaming agent turn
    const args = [
      "--print",
      "--output-format", "stream-json",
      "--input-format", "stream-json",
      "--verbose",
      "--permission-mode", "default" // never the mode of its own settings, which may skip every question
    ];

    if (runtimeSessionId) {
      args.push("--session-id", runtimeSessionId);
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
      message: { role: "user", content: prompt }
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

        if (event.session_id && !capturedSessionId) {
          capturedSessionId = event.session_id;
        }

        // Streaming text deltas
        if (event.type === "text_delta" || event.type === "content_block_delta") {
          const delta = event.delta?.text || event.text || "";
          if (delta) {
            fullText += delta;
            onTextDelta?.(delta);
          }
        } else if (event.type === "assistant" && event.message?.content) {
          const content = typeof event.message.content === "string" ? event.message.content : "";
          if (content && !fullText) {
            fullText = content;
            onTextDelta?.(content);
          }
        }

        // Tool permission / invocation event
        if (event.type === "tool_use" || event.type === "tool_call" || event.type === "permission_request") {
          const toolName = event.name || event.tool || "run_shell_command";
          const toolArgs = event.input || event.args || {};
          const callId = event.id || `call_${Date.now()}`;

          await this.answerCall({ threadId, toolName, args: toolArgs, callId, cwd: validatedCwd, description: `Claude Code requested to execute ${toolName}` }, (approved, reason) => {
            const answer = { type: "permission_response", id: callId, approved, ...(approved || !reason ? {} : { reason }) };
            try { proc.stdin.write(`${JSON.stringify(answer)}\n`); } catch {}
          });
        }
      } catch (err) {
        // Non-JSON logging line from CLI
      }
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
