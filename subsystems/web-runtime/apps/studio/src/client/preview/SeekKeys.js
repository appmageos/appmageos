// Keyboard seeking in the preview, like a video player (request 2026-12-11: "an easy way to seek … arrow keys
// and modifiers"). One pure function decides what a key does, so the link page and its test share it.
//
//   ← / →            5 s back / forward
//   Shift + ← / →    1 s
//   Ctrl/Cmd + ← / → previous / next scene (previous goes to the start of this scene first, after its first 1.5 s)
//   ↑ / ↓            previous / next scene
//   , / .            one frame back / forward
//   0 … 9            jump to 0 % … 90 % of the range
//
// Alt is left to the browser (Alt + ← is "back" in most browsers).

export const SEEK_KEYS_HELP = "← → 5 s · Shift 1 s · Ctrl/⌘ or ↑ ↓ scene · , . frame · 0–9 jump";

const SCENE_RESTART = 1.5;

/**
 * What a key does to the playhead: `{ seek: seconds }`, `{ step: frames }`, or null when the key is not a seek key.
 * @param {{key: string, shiftKey?: boolean, ctrlKey?: boolean, metaKey?: boolean, altKey?: boolean}} e
 * @param {{t: number, from: number, to: number, scenes?: Array<{start: number, end: number}>}} at
 */
export function seekKey(e, { t, from, to, scenes = [] }) {
  if (e.altKey) return null;
  const clamp = x => Math.min(to, Math.max(from, x));
  const starts = scenes.map(s => s.start).filter(Number.isFinite).sort((a, b) => a - b);
  const prevScene = () => {
    const cur = starts.filter(s => s <= t + 1e-3).at(-1) ?? from;
    return clamp(t - cur > SCENE_RESTART ? cur : (starts.filter(s => s < cur - 1e-3).at(-1) ?? from));
  };
  const nextScene = () => clamp(starts.find(s => s > t + 1e-3) ?? to);
  const jump = e.ctrlKey || e.metaKey;
  switch (e.key) {
    case "ArrowLeft": return { seek: jump ? prevScene() : clamp(t - (e.shiftKey ? 1 : 5)) };
    case "ArrowRight": return { seek: jump ? nextScene() : clamp(t + (e.shiftKey ? 1 : 5)) };
    case "ArrowUp": return jump || e.shiftKey ? null : { seek: prevScene() };
    case "ArrowDown": return jump || e.shiftKey ? null : { seek: nextScene() };
    case ",": return jump ? null : { step: -1 };
    case ".": return jump ? null : { step: 1 };
    default:
      if (!jump && /^[0-9]$/.test(e.key)) return { seek: clamp(from + (to - from) * Number(e.key) / 10) };
      return null;
  }
}
