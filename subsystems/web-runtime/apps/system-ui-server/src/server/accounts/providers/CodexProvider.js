import { BoxCliAccountProvider } from "../BoxCliAccountProvider.js";

export default class CodexProvider extends BoxCliAccountProvider {
  static id = "codex-cli";
  static name = "Codex CLI";
  static icon = "bi bi-terminal-split";
  static cliBinary = "codex";
  static catalogAppId = "openai-codex";
}
