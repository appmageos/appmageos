// The small sound bar of the recording options and of the panel's recording sign.

/** The names people read for the two sources. */
export const SOUND_ICONS = { mic: "bi-mic-fill", desktop: "bi-volume-up-fill" };

/** After this long without any sound from the microphone, the person is told. */
export const SILENT_SECONDS = 5;

/** How far a bar is filled, 0 to 100: speech sits in the upper half, -60 dB is empty. */
export function barPercent(peakDb) {
  return Number.isFinite(peakDb) ? Math.round(Math.min(1, Math.max(0, (peakDb + 60) / 60)) * 100) : 0;
}

/** Only the microphone: a computer that plays nothing is not a fault. */
export function microphoneIsSilent(sound = []) {
  return sound.some(({ source, silentSeconds, failed }) => source === "mic" && !failed && silentSeconds >= SILENT_SECONDS);
}

/** The microphone can't be measured, so nobody knows whether it is heard. */
export function microphoneIsUnknown(sound = []) {
  return sound.some(({ source, failed }) => source === "mic" && failed);
}

/** Levels as they may come from the backend, made safe to draw and to put in a state. */
export function cleanSound(sound) {
  return (Array.isArray(sound) ? sound : []).filter(item => Object.hasOwn(SOUND_ICONS, item?.source)).slice(0, 2).map(({ source, peakDb, silentSeconds, failed }) =>
    ({ source, peakDb: Number.isFinite(peakDb) ? peakDb : null, silentSeconds: Number.isFinite(silentSeconds) ? silentSeconds : 0, ...(failed === true ? { failed } : {}) }));
}

/** Draws the levels into the bars (`[data-sound]`) under root; a bar without a level is hidden. */
export function drawSound(root, sound = []) {
  for (const bar of root?.querySelectorAll?.("[data-sound]") || []) {
    const level = sound.find(item => item.source === bar.dataset.sound);
    bar.hidden = !level;
    const fill = bar.querySelector(".sound-fill");
    if (fill) fill.style.inlineSize = `${barPercent(level?.peakDb)}%`;
  }
}

export const soundStyles = `
.sound-bar {
  display: inline-block;
  inline-size: 40px;
  block-size: 4px;
  border-radius: var(--os-radius-pill);
  background: color-mix(in srgb, currentColor 22%, transparent);
  overflow: hidden;
}
.sound-fill {
  display: block;
  block-size: 100%;
  inline-size: 0;
  border-radius: inherit;
  background: currentColor;
  transition: inline-size var(--os-motion-duration-fast) linear;
}
[data-sound][hidden] { display: none !important; }
@media (prefers-reduced-motion: reduce) { .sound-fill { transition: none; } }`;
