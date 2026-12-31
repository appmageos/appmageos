// Every event a session sends, and who besides the signed-in person's own surfaces may receive it
// (shared/audience.js decides). A new event is added here first: scripts/check-shell-bridge.mjs fails
// the build on one that is not listed, and an unlisted one reaches the person's own surfaces only.
//
// PERSON: the shell, the built-in apps and local programs. Most events carry the person's own data.
const PERSON = `
  ALL_SERVICES_READY calendar-conflict
  account-sync-changed account:oauth-completed account:oauth-failed agent:approval-request
  agent:approval-resolved agent:approval-withdrawn agent:avatar-control agent:call-completed agent:context-changed
  agent:countdowns agent:model-status agent:permission-changed agent:quality-warning agent:settings-changed
  agent:skill-completed agent:steer-accepted agent:steer-delivered agent:stream-delta agent:subagent-update
  agent:thread-deleted agent:thread-model-changed agent:tool-activity agent:turn-outcome agent:voice-level agent:voice-show agentResponse
  ai-avatar-wake-activate app-center-automatic-updates-changed app-center-content-apply app-center-content-changed app-center-content-removed
  app-center-open-changed app-center-runtime-state-changed app-data-changed app-download:control
  app-tray-items-changed app-window-options-changed app-window-quit app:open-tab app:resident-evict app:resident-show
  appmage-account-changed appmage-account-progress assistant-readiness-changed local-voice-state-changed assistant:action
  assistant:settings-change assistant:show-how assistant:show-how-end assistant:voice-overlay assistant:voice-pill
  audio-focus:changed audio-playback-ended audio-playback-started audio-state-changed audio-voice-started audio_out
  availability-changed bluetooth-pairing-code bluetooth-state-changed box-launch-status boxes-changed
  browser-controller:command browser:chosen-login calendar-calendars-changed calendar-events-changed
  calendar-sync-state-changed camera-privacy-changed capture-take-started capture-take-stopped chat-blocklist-updated
  chat-call-received chat-conversation-cleared chat-conversation-created chat-conversation-deleted chat-conversation-updated
  chat-conversations-refresh chat-draft-changed chat-group-participants-changed chat-history-sync-progress chat-history-sync-status
  chat-message-added chat-message-removed chat-message-updated chat-pin-updated chat-presence-updated
  chat-reaction-added chat-reaction-removed chat-reactions-updated chat-source-removed chat-source-resync-started
  chat-source-updated compositor-mirrors-reset compositor-state-changed contacts-changed desktop-context-menu-click
  desktop-context-menu-request desktop-dock-settings-updated desktop-launch-app desktop-peek-state
  desktop-wallpaper-changed desktop-window-layout-changed desktop-window-mode-changed desktop-window-places-changed
  desktop-window-probe desktop-window-recover desktop-window-state-changed desktop.window-responsiveness
  desktopAppsChanged devices-trust-changed display-trial:ask displays-changed dnd-state-changed document-file-written experience:create
  experience:destroy experience:event-out experience:invoke focus-changed forward-panel-click
  keyring:reveal-grants-ended keyring:reveal-requested keyrings-changed launcher-pins-updated
  launcher-recent-files-updated live-captions:state live-captions:text local-ai:model-download-status
  local-ai:runner-status lock-wallpaper-changed machine-policy-refused machines:event mail-changed
  media-playback-changed media-playback-control media-state-changed media:interruption memory-pressure
  memory-pressure:discard MIC_LEVEL microphone-privacy-changed notification-dismissed notification-received
  omnisearch:stream online-accounts-changed platform-state-changed power-state-changed power:state-changed
  pro-status-changed projects:changed removable-media-changed reload-desktop reload-lock reloadComponent remote-sign-changed
  root-interactions-changed
  screencast-paused screencast-resumed screencast-started screencast-stopped session-end:activities
  session-end:closed session-end:confirm session-end:preparing session-end:review session-end:schedule settings-not-applied storage-sync-policies-changed
  studio:library studio:render subsystem-state-changed super-key-state-changed system-controls-changed system-metrics-snapshot
  system-storage-changed task-list-updated task-progress terminal:data terminal:exit
  terminal:title transient-surface-close transient-surface-ended transient-surface-geometry
  transient-surface-host-discovery transient-surface-interaction transient-surface-open transient-surface-result
  transient-surface-update tray-items-changed trigger-desktop-shortcut user-accounts-changed user-avatar-changed
  user-extensions-changed voice_session_ended voip-agent-progress voip-agent-state-changed voip-call-added
  voip-call-ended voip-call-updated voip-incoming-call voip-network-recovery-changed voip-registration-changed
  voip-service-state-changed voip-state-changed voip-voicemail-changed wake-word:heard wake-word:state-changed
  whatsapp-connection-state whatsapp-qr-update workspace-changed
`;

// Shared further. `loginScreen: true`: also the page shown before anybody has signed in.
// `app`: installed apps. "own": only when it is addressed to the app's own connection (an answer to
// its own call), never a broadcast; otherwise the permission the app must hold (AppPermissions.js).
const SHARED = {
  "a11y:caret-follow": { loginScreen: true },
  "connectivity-changed": { loginScreen: true, app: "system-basics" },
  "directory-changed": { app: "own" },
  "keyboard-layout-changed": { loginScreen: true },
  "login-wallpaper-changed": { loginScreen: true },
  "reload-login": { loginScreen: true },
  // Only that a remote session shows the login screen, and its kind: no id, link, name or address (RemoteSignService.js).
  "remote-login-sign-changed": { loginScreen: true },
  "reload-page": { loginScreen: true },
  "search-completed": { app: "own" },
  "search-failed": { app: "own" },
  "search-result-chunk": { app: "own" },
  "session-update": { loginScreen: true },
  "SETTINGS_CHANGED": { loginScreen: true },
  "shell-surface-ready": { loginScreen: true },
  "ui-controller:command": { loginScreen: true, app: "own" },
  "ui-controller:registered": { loginScreen: true, app: "own" },
  "wallpaper-changed": { loginScreen: true },
};

export const EVENT_TOPICS = Object.freeze({
  ...Object.fromEntries(PERSON.trim().split(/\s+/u).map((topic) => [topic, Object.freeze({})])),
  ...Object.fromEntries(Object.entries(SHARED).map(([topic, entry]) => [topic, Object.freeze(entry)])),
});
