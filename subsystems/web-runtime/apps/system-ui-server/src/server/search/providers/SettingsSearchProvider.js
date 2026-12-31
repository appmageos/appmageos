import { OmniSearchProvider } from "../OmniSearchProvider.js";

const SETTINGS_PANEL_KEYWORDS = {
  appearance: ["theme", "dark", "light", "colors", "style", "accent"],
  background: ["wallpaper", "desktop", "image", "picture", "screensaver"],
  display: ["resolution", "monitor", "screen", "scale", "dpi", "refresh rate", "hdr"],
  "mouse-touchpad": ["cursor", "trackpad", "pointer", "sensitivity", "scroll", "touch"],
  dock: ["taskbar", "panel", "icons", "bottom bar", "position"],
  workspaces: ["virtual desktop", "spaces", "multitasking"],
  audio: ["sound", "volume", "microphone", "speaker", "headphones", "input", "output", "recording"],
  locale: ["time", "date", "clock", "timezone", "region", "format"],
  language: ["keyboard layout", "input language", "translations", "spellcheck"],
  keyboard: ["shortcuts", "hotkeys", "keybinds", "repeat rate"],
  wifi: ["wireless", "network", "internet", "ssid", "hotspot"],
  network: ["ethernet", "ip", "dns", "vpn", "gateway", "proxy"],
  mesh: ["private network", "peers", "supernet", "vpn", "remote computers"],
  bluetooth: ["wireless devices", "headphones", "pair", "connect", "audio"],
  printers: ["print", "cups", "scanner", "paper"],
  "cloud-drives": ["rclone", "google drive", "onedrive", "dropbox", "s3", "nextcloud", "storage"],
  sync: ["backup sync", "cloud sync", "rclone sync", "periodic"],
  backup: ["snapshot", "restore", "timemachine", "btrfs", "archive"],
  "storage-analyzer": ["disk usage", "cleaner", "space", "storage", "free"],
  disks: ["partitions", "format", "mount", "drive", "filesystem", "nvme", "ssd"],
  security: ["lock screen", "password", "pin", "keyring", "encryption"],
  firewall: ["ports", "ufw", "nftables", "rules", "traffic", "block"],
  "my-account": ["profile", "user", "name", "picture", "password", "avatar"],
  "online-accounts": ["google", "microsoft", "whatsapp", "nextcloud", "imap", "smtp", "sip", "ai"],
  "connected-devices": ["magelink", "my phone", "trusted devices", "connected devices", "pair device", "forget device", "remove device", "lost phone"],
  phone: ["dialer settings", "voip", "sip", "calls", "webrtc"],
  users: ["accounts", "add user", "remove user", "permissions", "sudo"],
  greeter: ["login screen", "autologin", "welcome"],
  // Moved into the AppMage Account page (Settings movedPanels.js): this opens it with that row open.
  "portal-connection": ["server address", "portal connection", "portal url", "osportal", "self-hosted", "remote management"],
  // The AppMage Account panel: its old name stays a search alias.
  "appmage-account": ["appmage account", "pro account", "appmage login", "enrollment", "subscription", "license", "billing", "private network", "supernet", "mesh"],
  startup: ["autostart", "login items", "boot apps"],
  "default-apps": ["file associations", "mime types", "default browser", "default mail"],
  "launcher-apps": ["hide apps", "drawer", "app visibility"],
  omnisearch: ["search settings", "providers", "omnibox", "history"],
  subsystems: ["sysext"],
  hardware: ["cpu", "gpu", "ram", "memory", "battery", "sensor", "temperatures"],
  "system-identity": ["hostname", "device name", "machine id"],
  environment: ["env variables", "path", "session"],
  about: ["version", "kernel", "os", "updates", "changelog", "system info"],
  "ai-agent": ["assistant", "llm", "deepseek", "openai", "claude", "gemini", "ai settings"],
  avatar: ["mascot", "3d avatar", "vrm", "voice agent", "talking head"]
};

/** Panels whose title isn't their id in title case. */
const SETTINGS_PANEL_TITLES = {
  "appmage-account": "AppMage Account", "portal-connection": "Advanced: server address", background: "Desktop Background", "mouse-touchpad": "Mouse & Touchpad", dock: "Dock & Panel",
  locale: "Date & Time", wifi: "Wi-Fi", "storage-analyzer": "Storage & Space Analyzer", disks: "Disks & Partitions",
  "connected-devices": "Connected devices", greeter: "Login Screen", "default-apps": "Default Applications", audio: "Sound"
};

const SETTINGS_SUBSECTION_KEYWORDS = [
  { id: "whatsapp", panelId: "online-accounts", name: "WhatsApp", category: "messaging", keywords: ["whatsapp", "wa", "messages", "meta"], icon: "bi bi-whatsapp" },
  { id: "twilio", panelId: "online-accounts", name: "Twilio / SIP", category: "telephony", keywords: ["twilio", "sip", "trunk", "voip", "phone provider"], icon: "bi bi-telephone-outbound" },
  { id: "google", panelId: "online-accounts", name: "Google Account", category: "cloud", keywords: ["google", "gmail", "gdrive", "calendar sync", "oauth"], icon: "bi bi-google" },
  { id: "microsoft", panelId: "online-accounts", name: "Microsoft 365", category: "cloud", keywords: ["microsoft", "office365", "outlook", "onedrive", "azure"], icon: "bi bi-microsoft" },
  { id: "nextcloud", panelId: "online-accounts", name: "Nextcloud", category: "cloud_storage", keywords: ["nextcloud", "owncloud", "webdav", "caldav", "carddav"], icon: "bi bi-cloud-check" },
  { id: "imap_smtp", panelId: "online-accounts", name: "Email (IMAP/SMTP)", category: "email", keywords: ["email", "imap", "smtp", "mail account"], icon: "bi bi-envelope-at" },
  { id: "sip", panelId: "online-accounts", name: "SIP / VoIP Account", category: "telephony", keywords: ["sip", "voip", "pbx", "freeswitch", "asterisk"], icon: "bi bi-telephone" },
  { id: "openai", panelId: "online-accounts", name: "OpenAI API Key", category: "ai_providers", keywords: ["openai", "chatgpt", "gpt-4", "api key"], icon: "bi bi-cpu" },
  { id: "anthropic", panelId: "online-accounts", name: "Anthropic Claude Key", category: "ai_providers", keywords: ["anthropic", "claude", "api key"], icon: "bi bi-robot" },
  { id: "deepseek", panelId: "online-accounts", name: "DeepSeek API Key", category: "ai_providers", keywords: ["deepseek", "r1", "v3", "api key"], icon: "bi bi-cpu-fill" }
];

/**
 * SettingsSearchProvider: Deep links directly to specific Settings panels and subpages.
 */
export class SettingsSearchProvider extends OmniSearchProvider {
  static id = "settings";
  static holds = { none: "names of settings" };
  static label = "Settings";
  static icon = "bi bi-gear-wide-connected";
  static priority = 25;
  static opensOnly = true;
  static defaultEnabled = true;
  static inMemory = true;

  async search(query) {
    const q = OmniSearchProvider.fold(query);
    if (!q) return [];

    const configRpc = await this.appServer.getService("OSConfigurationService");
    if (!configRpc) return [];

    const { t, names } = await this.language();
    const results = [];

    // 1. Check specific sub-sections / provider entries (e.g. WhatsApp, Twilio, Google in Online Accounts)
    for (const sub of SETTINGS_SUBSECTION_KEYWORDS) {
      let score = 0;
      const called = names(sub.name);
      if (called.includes(q)) score = 560;
      else if (called.some(name => name.startsWith(q))) score = 430;
      else if (called.some(name => name.includes(q))) score = 290;
      else if (sub.keywords.some(k => k === q)) score = 410;
      else if (sub.keywords.some(k => k.startsWith(q))) score = 280;
      else if (sub.keywords.some(k => k.includes(q))) score = 170;

      if (score > 0) {
        results.push(
          this.createResult({
            id: `panel:${sub.panelId}:${sub.id}`,
            title: t(sub.name),
            subtitle: `${t("Settings")} > ${t("Online Accounts")} > ${t(sub.name)}`,
            icon: sub.icon || "bi bi-person-badge",
            category: "Settings",
            badge: "ACCOUNT",
            score,
            actions: [
              { id: "default", label: `Configure ${sub.name}`, icon: "bi bi-box-arrow-in-up-right" }
            ],
            payload: {
              appId: "org.appmage.Settings",
              tab: sub.panelId,
              section: sub.id,
              provider: sub.id,
              category: sub.category
            }
          })
        );
      }
    }

    // 2. Check main panels
    for (const [panelId, keywords] of Object.entries(SETTINGS_PANEL_KEYWORDS)) {
      const idTitle = panelId
        .split("-")
        .map(w => w.charAt(0).toUpperCase() + w.slice(1))
        .join(" ");
      const panelTitle = SETTINGS_PANEL_TITLES[panelId] || idTitle;

      let score = 0;
      const called = names(panelTitle, idTitle);
      const words = names(...keywords);

      if (called.includes(q)) score = 550;
      else if (called.some(name => name.startsWith(q))) score = 420;
      else if (called.some(name => name.includes(q))) score = 280;
      else if (words.includes(q)) score = 380;
      else if (words.some(k => k.startsWith(q))) score = 260;
      else if (words.some(k => k.includes(q))) score = 160;

      if (score > 0) {
        results.push(
          this.createResult({
            id: `panel:${panelId}`,
            title: t(panelTitle),
            subtitle: `${t("Settings")} > ${t(panelTitle)}`,
            icon: "bi bi-gear-fill",
            category: "Settings",
            badge: "SETTING",
            score,
            actions: [
              { id: "default", label: "Open Setting", icon: "bi bi-box-arrow-in-up-right" }
            ],
            payload: {
              appId: "org.appmage.Settings",
              tab: panelId
            }
          })
        );
      }
    }

    return results;
  }

  async execute(item) {
    const registry = await this.appServer.getService("DesktopAppRegistryService");
    if (!registry) throw new Error("DesktopAppRegistryService not available");

    return registry.launchApp("org.appmage.Settings", {
      tab: item.payload?.tab || item.rawId.replace(/^panel:/, "").split(":")[0],
      provider: item.payload?.provider,
      section: item.payload?.section,
      category: item.payload?.category
    });
  }
}
