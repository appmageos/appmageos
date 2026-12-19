// Media's remaining UI text goes through t(), and "Unknown Artist" is
// translated only for display (it is also a stored and compared sentinel).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { MediaPlaybackBar } from "../src/client/components/shell/MediaPlaybackBar.js";

const pseudo = (key, values = {}) => `⟦${String(key).replace(/\{(\w+)\}/gu, (_, name) => values[name] ?? `{${name}}`)}⟧`;

function withPseudoLocale(run) {
  const previous = globalThis.window;
  globalThis.window = { translationManager: { t: pseudo } };
  globalThis.translationManager = globalThis.window.translationManager;
  try { return run(); } finally { globalThis.window = previous; delete globalThis.translationManager; }
}

function barMarkup({ artist = "Unknown Artist", isLive = false, visualizerMode = "spectrum" } = {}) {
  const bar = Object.create(MediaPlaybackBar.prototype);
  const track = { title: "Fixture", artist, kind: "audio", isLive };
  Object.assign(bar, {
    element: { innerHTML: "" }, visualizerMode, playback: { queue: { items: [1] } }, workspaceState: { activeTab: "music" },
    playbackState: { status: "playing", repeatMode: "off", shuffle: false, muted: false, volume: 0.8, duration: 245, playbackRate: 1.5, currentTrack: track }
  });
  bar._render();
  return { html: bar.element.innerHTML, track };
}

test("playback bar titles and the Unknown Artist display go through t()", () => withPseudoLocale(() => {
  const { html, track } = barMarkup();
  assert.match(html, /title="⟦Playback speed: 1\.5x⟧"/u);
  assert.match(html, /title="⟦Audio visualizer \(⟦Spectrum⟧\)\. Click to cycle: Oscilloscope, Spectrum, Off⟧"/u);
  assert.match(html, /title="⟦Previous \(P\)⟧"/u);
  assert.match(html, /title="⟦Next \(N\)⟧"/u);
  assert.match(html, /class="media-bar-artist[^"]*" title="⟦Unknown Artist⟧">⟦Unknown Artist⟧</u);
  assert.equal(track.artist, "Unknown Artist", "the stored sentinel is never rewritten");
  const live = barMarkup({ isLive: true }).html;
  assert.equal((live.match(/title="⟦Not Available for Live Radio⟧"/gu) || []).length, 2);
  assert.match(barMarkup({ artist: "Real Artist" }).html, /title="Real Artist">Real Artist</u, "user data is not translated");
}));

test("radio and home headings use tr(); sentinel comparisons stay on the English value", async () => {
  const radio = await readFile(new URL("../src/client/components/radio/RadioHomeView.js", import.meta.url), "utf8");
  for (const key of ["Stations in Your Region", "Most Popular Worldwide", "Trending Now"]) {
    assert.ok(radio.includes(`\${tr("${key}")}`), key);
  }
  const home = await readFile(new URL("../src/client/components/home/MediaHomeView.js", import.meta.url), "utf8");
  assert.ok(home.includes("${esc(displayArtist(s.artist))}") && !home.includes('s.artist || "Unknown Artist"'));
  const menu = await readFile(new URL("../src/client/components/shell/MediaContextMenu.js", import.meta.url), "utf8");
  assert.ok(menu.includes('item.artist !== "Unknown Artist"'), "the context menu still compares the stored sentinel");
});

test("every new key exists in all five dictionaries with placeholders kept", async () => {
  const keys = ["Stations in Your Region", "Most Popular Worldwide", "Trending Now", "Unknown Artist", "Previous (P)", "Next (N)",
    "Not Available for Live Radio", "Playback speed: {rate}x", "Oscilloscope", "Spectrum",
    "Audio visualizer ({mode}). Click to cycle: Oscilloscope, Spectrum, Off", "No Media Playing", "Select a song, video, or radio station"];
  for (const lang of ["en", "es", "ar", "hi", "ta"]) {
    const dict = JSON.parse(await readFile(new URL(`../../system-ui-server/src/client/i18n/${lang}.json`, import.meta.url), "utf8"));
    for (const key of keys) {
      assert.ok(dict[key], `${lang}: ${key}`);
      if (lang !== "en") assert.notEqual(dict[key], key, `${lang}: ${key} is translated`);
      for (const placeholder of key.match(/\{\w+\}/gu) || []) assert.ok(dict[key].includes(placeholder), `${lang}: ${key} keeps ${placeholder}`);
    }
  }
});
