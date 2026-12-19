import { t } from "./i18n.js";

// Shown while a real install/coexist ExecutePlan RPC call is in flight,
// alongside (never instead of) the real, polled progress bar --
// OsInstallerApp.renderInstallProgress() pins that bar to the bottom of
// the window and gives this carousel the entire remaining space, so
// each entry also carries its own generated background instead of
// sitting in a small fixed-size card.
//
// Backgrounds are procedurally generated SVG data URIs, not shipped
// image assets -- deterministic per entry (same seed always produces
// the same look), on-brand (each draws from the product's own accent
// palette), and free of any external/network dependency during install,
// when connectivity may not even exist yet.
function blobBackground({ seed, from, to, accent }) {
  // A small deterministic PRNG (not real randomness) so the same entry
  // always renders identically across renders/reloads -- xorshift32,
  // seeded from the string.
  let state = 0;
  for (let index = 0; index < seed.length; index += 1) state = (state * 31 + seed.charCodeAt(index)) >>> 0;
  const rand = () => {
    state ^= state << 13; state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5; state >>>= 0;
    return state / 0xffffffff;
  };
  const blobs = Array.from({ length: 5 }, () => {
    const cx = Math.round(rand() * 1200);
    const cy = Math.round(rand() * 700);
    const r = Math.round(140 + rand() * 260);
    const opacity = (0.10 + rand() * 0.16).toFixed(2);
    return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${accent}" opacity="${opacity}" />`;
  }).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="700" viewBox="0 0 1200 700">
    <defs>
      <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${from}" />
        <stop offset="100%" stop-color="${to}" />
      </linearGradient>
      <filter id="blur"><feGaussianBlur stdDeviation="60" /></filter>
    </defs>
    <rect width="1200" height="700" fill="url(#g)" />
    <g filter="url(#blur)">${blobs}</g>
  </svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

// Title and description are getters so each render reads them in the current language.
export const FEATURE_SHOWCASE = [
  {
    icon: "bi-boxes",
    get title() { return t("Run Android and Windows apps"); },
    get description() { return t("Run supported Android and Windows apps alongside your other apps using Boxes."); },
    bg: blobBackground({ seed: "android-windows", from: "#171b2e", to: "#241a3d", accent: "#7c6bff" })
  },
  {
    icon: "bi-cloud-check-fill",
    get title() { return t("Your setup, anywhere"); },
    get description() { return t("Keep the same account, apps, and settings across USB drives and installed machines."); },
    bg: blobBackground({ seed: "cloud-anywhere", from: "#0f2233", to: "#123049", accent: "#33b1ff" })
  },
  {
    icon: "bi-shield-lock-fill",
    get title() { return t("Built for coexistence"); },
    get description() { return t("Install AppMageOS next to Windows or Linux and choose which one to start each time."); },
    bg: blobBackground({ seed: "coexistence", from: "#131f16", to: "#173321", accent: "#3ddc84" })
  },
  {
    icon: "bi-lightning-charge-fill",
    get title() { return t("Fast by default"); },
    get description() { return t("AppMageOS starts quickly and stays light, even on modest hardware."); },
    bg: blobBackground({ seed: "fast-default", from: "#241a12", to: "#3a2313", accent: "#ffab40" })
  },
  {
    icon: "bi-grid-fill",
    get title() { return t("A real app catalog"); },
    get description() { return t("Install apps and themes from the App Center in a click."); },
    bg: blobBackground({ seed: "app-catalog", from: "#241222", to: "#3a1830", accent: "#ff5ec4" })
  }
];
