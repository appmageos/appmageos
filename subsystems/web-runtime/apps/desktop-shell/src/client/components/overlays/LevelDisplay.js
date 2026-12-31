// LevelDisplay -- the small display that says the new level after a key for loudness, mute, the microphone or the
// brightness was pressed (LevelKeys.js in system-ui-server). It takes no keyboard and no pointer, and goes away by
// itself. One display: a held key updates it. Spec: project/docs/architecture/design/ui/level-keys-and-display.md
const SHOWN_MS = 1500;
/** A held key changes the level many times a second; a screen reader hears where it ended. */
const SPEAK_AFTER_MS = 350;

export const LEVEL_DISPLAY_STYLES = `
  .os-level { position: fixed; inset-inline: 0; inset-block-end: max(184px, 18vh); display: flex; justify-content: center; pointer-events: none;
    z-index: 20100; opacity: 0; transition: opacity var(--os-motion-duration-base) ease; }
  .os-level.is-shown { opacity: 1; }
  .os-level-box { display: flex; align-items: center; gap: 12px; min-inline-size: min(280px, calc(100vw - 32px)); max-inline-size: calc(100vw - 32px); box-sizing: border-box;
    padding: 12px 18px; border: 1px solid var(--os-border-color); border-radius: var(--os-radius-pill, 999px); background: var(--os-surface-raised);
    color: var(--os-text-primary); font-size: var(--os-text-sm, 14px); box-shadow: var(--os-shadow-lg, 0 12px 32px rgba(0, 0, 0, .35)); }
  .os-level-box i { font-size: var(--os-font-size-xl); line-height: 1; flex: none; }
  .os-level-track { flex: 1; block-size: 6px; border-radius: 3px; overflow: hidden; background: color-mix(in srgb, var(--os-text-primary) 22%, transparent); }
  .os-level-fill { block-size: 100%; border-radius: inherit; background: var(--os-accent); transition: inline-size var(--os-motion-duration-fast) linear; }
  .os-level-text { font-variant-numeric: tabular-nums; }
  .os-level-track[hidden] { display: none; }
  .os-level-said { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  @media (prefers-reduced-motion: reduce) { .os-level, .os-level-fill { transition: none; } }
  :root[data-reduced-motion="true"] .os-level, :root[data-reduced-motion="true"] .os-level-fill { transition: none; }
  :root[data-contrast="high"] .os-level-box { border: 2px solid var(--os-text-primary); }
`;

/** What the display shows for a level: { icon, percent (null: no bar), text, said }. */
export function levelView({ kind, percent, muted = false, unavailable = false } = {}, t = (key) => key, number = (n) => `${n}%`) {
  if (kind === "brightness") {
    if (unavailable) return words("bi-brightness-high-fill", t("This screen's brightness can't be changed here"));
    return bar("bi-brightness-high-fill", percent, t("Brightness"), number);
  }
  if (kind === "micMute") {
    if (unavailable) return words("bi-mic-mute-fill", t("No microphone found"));
    return muted ? words("bi-mic-mute-fill", t("Microphone off")) : words("bi-mic-fill", t("Microphone on"));
  }
  if (unavailable) return words("bi-volume-mute-fill", t("No sound device found"));
  // Louder or quieter while the sound is off: the bar moves, and the sound stays off.
  if (muted) return { ...bar("bi-volume-mute-fill", percent, t("Volume"), number), text: t("Muted"), said: t("Muted") };
  return bar(percent > 50 ? "bi-volume-up-fill" : percent > 0 ? "bi-volume-down-fill" : "bi-volume-off-fill", percent, t("Volume"), number);
}
const words = (icon, text) => ({ icon, percent: null, text, said: text });
const bar = (icon, percent, name, number) => ({ icon, percent: Math.min(100, Math.max(0, percent)), text: number(percent), said: `${name} ${number(percent)}` });

export class LevelDisplay {
  /** @param {{ mountRoot: Element, socket: object, t: Function, moveTo: (output: string) => void }} options */
  constructor({ mountRoot, socket, t = (key) => key, moveTo = () => {} }) {
    Object.assign(this, { socket, t, moveTo });
    const el = (tag, className, parent) => { const node = document.createElement(tag); node.className = className; parent.appendChild(node); return node; };
    this.layer = document.createElement("div");
    this.layer.className = "os-level";
    el("style", "", this.layer).textContent = LEVEL_DISPLAY_STYLES;
    this.box = el("div", "os-level-box", this.layer);
    // The spoken text is its own element: the picture changes with every step, the voice says the last one.
    this.box.setAttribute("aria-hidden", "true");
    this.icon = el("i", "bi", this.box);
    this.track = el("div", "os-level-track", this.box);
    this.fill = el("div", "os-level-fill", this.track);
    this.text = el("span", "os-level-text", this.box);
    this.said = el("div", "os-level-said", this.layer);
    this.said.setAttribute("role", "status");
    mountRoot.appendChild(this.layer);
    this._onControls = (data) => { if (data?.level) this.show(data.level); };
    this.socket?.on?.("system-controls-changed", this._onControls);
  }

  show(level) {
    if (level.output) this.moveTo(level.output);
    const lang = document.documentElement?.lang || undefined;
    const view = levelView(level, this.t, (n) => new Intl.NumberFormat(lang, { style: "percent" }).format(n / 100));
    this.icon.className = `bi ${view.icon}`;
    this.track.hidden = view.percent === null;
    if (view.percent !== null) this.fill.style.inlineSize = `${view.percent}%`;
    this.text.textContent = view.text;
    this.layer.classList.add("is-shown");
    clearTimeout(this._hide);
    clearTimeout(this._speak);
    this._speak = setTimeout(() => { this.said.textContent = view.said; }, SPEAK_AFTER_MS);
    this._hide = setTimeout(() => { this.layer.classList.remove("is-shown"); this.said.textContent = ""; }, SHOWN_MS);
  }

  dispose() {
    clearTimeout(this._hide);
    clearTimeout(this._speak);
    this.socket?.off?.("system-controls-changed", this._onControls);
    this.layer.remove();
  }
}
