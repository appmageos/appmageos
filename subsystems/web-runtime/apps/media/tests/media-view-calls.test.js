// What the Media views ask of the workspace, the player and the queue exists (docs/usage.md, "Your library" L11).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { MediaWorkspaceController } from "../src/client/MediaWorkspaceController.js";
import { MediaWorkspaceState } from "../src/client/MediaWorkspaceState.js";
import { MediaPlaybackController } from "../src/client/MediaPlaybackController.js";
import { MediaQueueController } from "../src/client/MediaQueueController.js";
import { MusicLibraryView } from "../src/client/components/music/MusicLibraryView.js";

const client = new URL("../src/client/", import.meta.url);

test("every method the views call on the workspace, the player and the queue exists", async () => {
  const app = await readFile(new URL("components/OsMediaApp.js", client), "utf8");
  // The app gives the workspace a few methods of the window it is drawn in.
  const given = new Set([...app.matchAll(/this\.workspace\.(\w+) = /gu)].map((match) => match[1]));
  const classes = { workspace: MediaWorkspaceController, playback: MediaPlaybackController, queue: MediaQueueController };
  const missing = [];
  let calls = 0;
  for (const name of await readdir(client, { recursive: true })) {
    if (!name.endsWith(".js")) continue;
    const source = await readFile(new URL(name, client), "utf8");
    for (const [, owner, method] of source.matchAll(/this\.(workspace|playback|queue)\??\.(\w+)\(/gu)) {
      calls++;
      if (!(method in classes[owner].prototype) && !(owner === "workspace" && given.has(method))) missing.push(`${name}: ${owner}.${method}`);
    }
  }
  assert.ok(calls > 50, `${calls} calls found`);
  assert.deepEqual(missing, []);
});

test("L11: Albums, Artists and Genres open by a click, a card opens its songs and Back returns to the list", () => {
  const state = new MediaWorkspaceState();
  state.setTab("music");
  const listeners = new Map();
  const node = (selector, attributes = {}) => ({ getAttribute: (name) => attributes[name], addEventListener: (type, run) => listeners.set(`${selector} ${type}`, run) });
  const nodes = {
    ".media-subtab": node("tab", { "data-subtab": "albums" }), ".media-btn-back": node("back"),
    ".media-album-card": node("album", { "data-album": "Two Discs", "data-artist": "Test Band" }), ".media-artist-card": node("artist", { "data-artist": "Test Band" })
  };
  const parts = {
    state, workspace: new MediaWorkspaceController({ workspaceState: state }), list: { failed: false }, _fetchActiveData() {}, _listed: () => null,
    element: { querySelector: (selector) => nodes[selector] || null, querySelectorAll: (selector) => (nodes[selector] ? [nodes[selector]] : []) }
  };
  const view = Object.create(MusicLibraryView.prototype, Object.fromEntries(Object.entries(parts).map(([key, value]) => [key, { value }])));
  view._bind();
  const click = (name) => listeners.get(`${name} click`)({ target: { closest: () => null } });
  click("tab");
  assert.equal(state.activeMusicSubtab, "albums");
  click("album");
  assert.deepEqual(state.viewDetailContext, { type: "album", name: "Two Discs", artist: "Test Band" });
  click("back");
  assert.equal(state.viewDetailContext, null);
  click("artist");
  assert.deepEqual(state.viewDetailContext, { type: "artist", name: "Test Band" });
});

test("a row drawn while its song plays has its number too, hidden until another song plays", () => {
  const view = Object.create(MusicLibraryView.prototype);
  view.playback = { state: { currentTrack: { id: "b" }, status: "playing" } };
  const rows = view._songRows(["a", "b"].map((id) => ({ id, title: id, artist: "x", album: "y", resource_path: `/${id}` })), 0).split("</tr>");
  assert.match(rows[0], /<span class="media-row-index">1<\/span>/u);
  assert.match(rows[1], /<span class="media-row-index" style="display: none">2<\/span>/u);
});
