// Owner benchmark (2026-12-10): when a recording plays music (the Assistant starts a song), the music bed is
// silent under it; the two musics never mix.
import { test, expect } from "bun:test";
import { applySoundDesign, bedTerms, envelopeDb, ownMusicSpans, OWN_MUSIC } from "../src/server/render/AudioDesign.js";

test("clips that carry their own music are merged into spans; silent or unflagged clips are not", () => {
  const plan = { audio: [
    { role: "narration", at: 10, duration: 4, music: true, volume: 1 },
    { role: "narration", at: 14.3, duration: 3, music: true, volume: 1 }, // joins the one before (gap < 2 fades)
    { role: "narration", at: 30, duration: 2, volume: 1 },
    { role: "narration", at: 40, duration: 2, music: true, volume: 0 },
  ], layers: [{ type: "media", at: 50, duration: 5, music: true, hasAudio: true, volume: 1 }] };
  expect(ownMusicSpans(plan)).toEqual([{ start: 10, end: 17.3 }, { start: 50, end: 55 }]);
});

test("the bed is silent while own music plays and back after it", () => {
  const terms = bedTerms({ at: 0, duration: 60, speech: [], sections: [], own: [{ start: 10, end: 17 }], params: { sections: "none" } });
  expect(envelopeDb(terms, 13)).toBeCloseTo(OWN_MUSIC.db, 3);
  expect(envelopeDb(terms, 5)).toBeCloseTo(0, 3);
  expect(envelopeDb(terms, 17 + OWN_MUSIC.fade + 0.05)).toBeCloseTo(0, 3);
});

test("applySoundDesign puts the own-music term on the bed", () => {
  const bed = { role: "music", at: 0, duration: 60, filters: [], design: [{ kind: "bed", plugin: "bed", params: {} }] };
  const plan = { duration: 60, scenes: [], layers: [], audio: [bed, { role: "narration", at: 20, duration: 6, music: true, volume: 1, filters: [] }] };
  applySoundDesign(plan);
  expect(bed.design[0].ownMusic).toBe(1);
});
