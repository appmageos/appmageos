// The credential set in a home folder: never mounted in the Assistant's sandbox (AgentSandbox.js).

export const ALWAYS_HIDDEN = Object.freeze([
  ".ssh", ".gnupg", ".local/share/keyrings", ".password-store", ".pki", ".netrc", ".git-credentials",
  ".aws", ".azure", ".kube", ".docker", ".npmrc", ".pypirc", ".cargo/credentials", ".cargo/credentials.toml",
  ".config/gh", ".config/hub", ".config/rclone", ".config/appmage/keyring", ".config/appmage/ai-agent",
  ".identity", ".identity-blob",
  ".mozilla", ".thunderbird", ".config/google-chrome", ".config/chromium", ".config/BraveSoftware", ".config/microsoft-edge",
  ".config/Signal", ".config/discord", ".config/Slack", ".config/Element", ".local/share/TelegramDesktop",
]);
