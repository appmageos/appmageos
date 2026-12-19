import { BoxCliAccountProvider } from "../BoxCliAccountProvider.js";

export default class ClaudeCodeProvider extends BoxCliAccountProvider {
  static id = "claude-code";
  static name = "Claude Code CLI";
  static icon = "bi bi-terminal-fill";
  static cliBinary = "claude";
  static catalogAppId = "anthropic-claude-code";
}
