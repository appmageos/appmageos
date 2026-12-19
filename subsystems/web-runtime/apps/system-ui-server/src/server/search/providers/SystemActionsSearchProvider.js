import { OmniSearchProvider } from "../OmniSearchProvider.js";

const SYSTEM_ACTIONS = [
  {
    id: "lock",
    action: "lock",
    title: "Lock Screen",
    subtitle: "Lock current session and show login screen",
    icon: "bi bi-lock-fill",
    keywords: ["lock", "screen", "session", "sleep"],
    score: 550
  },
  {
    id: "logout",
    action: "logout",
    title: "Log Out",
    subtitle: "End user session and return to greeter",
    icon: "bi bi-box-arrow-right",
    keywords: ["logout", "log off", "sign out", "exit"],
    score: 520
  },
  {
    id: "reboot",
    action: "reboot",
    title: "Restart System",
    subtitle: "Reboot AppMageOS",
    icon: "bi bi-arrow-clockwise",
    keywords: ["reboot", "restart", "reset"],
    score: 530
  },
  {
    id: "shutdown",
    action: "shutdown",
    title: "Shut Down",
    subtitle: "Power off device completely",
    icon: "bi bi-power",
    keywords: ["shutdown", "power off", "turn off", "halt"],
    score: 540
  },
  {
    id: "screenshot",
    action: "screenshot",
    title: "Take Screenshot",
    subtitle: "Capture screen, window, or area",
    icon: "bi bi-camera-fill",
    keywords: ["screenshot", "capture", "snip", "screen grab", "record"],
    score: 500
  },
  {
    id: "volume_mute",
    action: "volume_mute",
    title: "Toggle Mute",
    subtitle: "Mute or unmute master audio output",
    icon: "bi bi-volume-mute-fill",
    keywords: ["mute", "sound", "silence", "unmute"],
    score: 480
  },
  {
    id: "show_desktop",
    action: "show_desktop",
    title: "Show Desktop",
    subtitle: "Minimize all active windows",
    icon: "bi bi-window-desktop",
    keywords: ["show desktop", "minimize all", "clear screen"],
    score: 460
  }
];

/**
 * SystemActionsSearchProvider: Power, display, audio, and session controls.
 */
export class SystemActionsSearchProvider extends OmniSearchProvider {
  static id = "system";
  static label = "System Actions";
  static icon = "bi bi-sliders";
  static priority = 35;
  static defaultEnabled = true;

  async search(query) {
    const q = query.trim().toLowerCase();
    if (!q || q.length < 2) return [];

    const results = [];

    for (const act of SYSTEM_ACTIONS) {
      const titleLower = act.title.toLowerCase();
      let match = false;
      let score = 0;

      if (titleLower === q) {
        match = true;
        score = act.score + 100;
      } else if (titleLower.startsWith(q)) {
        match = true;
        score = act.score + 50;
      } else if (titleLower.includes(q)) {
        match = true;
        score = act.score;
      } else if (act.keywords.some(k => k === q)) {
        match = true;
        score = act.score + 60;
      } else if (act.keywords.some(k => k.startsWith(q))) {
        match = true;
        score = act.score + 20;
      }

      if (match) {
        results.push(
          this.createResult({
            id: act.id,
            title: act.title,
            subtitle: act.subtitle,
            icon: act.icon,
            category: "System Actions",
            badge: "ACTION",
            score,
            actions: [
              { id: "default", label: act.title, icon: act.icon }
            ],
            payload: {
              shortcutAction: act.action
            }
          })
        );
      }
    }

    return results;
  }

  async execute(item) {
    const shortcutService = await this.appServer.getService("DesktopShortcutService");
    if (!shortcutService) throw new Error("DesktopShortcutService not available");

    const action = item.payload?.shortcutAction || item.rawId;
    return shortcutService.execute(action);
  }
}
