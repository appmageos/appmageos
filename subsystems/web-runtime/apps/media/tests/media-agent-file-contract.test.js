import test from "node:test";
import assert from "node:assert/strict";
import { OsMediaApp } from "../src/client/components/OsMediaApp.js";
import { localMediaPath } from "../src/client/components/shell/MediaContextMenu.js";
import { MediaShortcutManager } from "../src/client/MediaShortcutManager.js";
import { ApplicationContract } from "../../system-ui-server/src/client/core/ApplicationContract.js";
import { mediaContract } from "./helpers/media-component-fixture.js";
import { MediaWorkspaceState } from "../src/client/MediaWorkspaceState.js";
import { MediaSidebar } from "../src/client/components/shell/MediaSidebar.js";

test("playlist sidebar discards stale reads and cannot update after destruction", async () => {
  const pending = [];
  let renders = 0;
  const sidebar = Object.assign(Object.create(MediaSidebar.prototype), {
    appClient: { rpc: () => new Promise(resolve => pending.push(resolve)) },
    _renderPlaylistsSublist: () => { renders++; }
  });
  const old = sidebar.refreshPlaylists(), current = sidebar.refreshPlaylists();
  pending[1]([{ id: "new", name: "new" }]); await current;
  pending[0]([{ id: "old", name: "old" }]); await old;
  assert.equal(sidebar.playlists[0].id, "new"); assert.equal(renders, 1);
  const closing = sidebar.refreshPlaylists(); sidebar.destroy();
  pending[2]([{ id: "late" }]); await closing;
  assert.equal(renders, 1);
});

test("playlist names and IDs are DOM data, not executable markup", () => {
  const make = () => ({ children: [], attributes: {}, dataset: {}, append(...children) { this.children.push(...children); }, appendChild(child) { this.children.push(child); },
    replaceChildren() { this.children = []; }, setAttribute(key, value) { this.attributes[key] = value; }, addEventListener() {} });
  const old = globalThis.document;
  globalThis.document = { createElement: make };
  try {
    const list = make();
    const sidebar = Object.assign(Object.create(MediaSidebar.prototype), { element: { querySelector: () => list },
      playlists: [{ id: '\" onclick=bad()', name: '<img src=x onerror=bad()>', itemCount: 2 }] });
    sidebar._renderPlaylistsSublist();
    const button = list.children[0];
    assert.equal(button.attributes['data-playlist-id'], '\" onclick=bad()');
    assert.equal(button.children[1].textContent, '<img src=x onerror=bad()>');
    assert.equal(button.children[1].dataset.i18nSkip, "", "a playlist's own name is never translated");
    assert.equal(button.innerHTML, undefined);
  } finally { if (old === undefined) delete globalThis.document; else globalThis.document = old; }
});

test("file menu and Ctrl/Meta+O share file command; modified transport keys do not hijack OS shortcuts", async () => {
  const calls = [];
  const manager = new MediaShortcutManager({ execute: async id => calls.push(id) });
  const event = (code, extra = {}) => ({ code, target: { tagName: "BODY" }, preventDefault() { this.prevented = true; }, ...extra });
  for (const modifier of ["ctrlKey", "metaKey"]) {
    manager._onKeyDown(event("KeyO", { [modifier]: true }));
    manager._onKeyDown(event("KeyU", { [modifier]: true }));
    for (const code of ["Space", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "KeyM"]) {
      const key = event(code, { [modifier]: true });
      manager._onKeyDown(key); assert.equal(key.prevented, undefined);
    }
  }
  assert.deepEqual(calls, ["workspace.file.open", "workspace.url.open", "workspace.file.open", "workspace.url.open"]);
  for (const extra of [{ altKey: true }, { isComposing: true }, { defaultPrevented: true }, { target: { tagName: "INPUT" } }]) {
    manager._onKeyDown(event("Space", extra));
  }
  assert.equal(calls.length, 4);
  manager._onKeyDown(event("ArrowRight", { shiftKey: true }));
  assert.equal(calls.at(-1), "playback.seek.relative");
  const menu = OsMediaApp.prototype.buildMenuModel.call({ t: value => value });
  assert.equal(menu[0].items.find(item => item.id === "open-file").commandId, "workspace.file.open");
  let picked = 0;
  const contract = mediaContract({ workspaceController: { openFile: async () => { picked++; return null; } },
    workspaceState: new MediaWorkspaceState(), playbackController: { state: { subtitleTracks: [], subscribeState: () => () => {} },
      queue: { items: [], revision: 0, getCurrent: () => null, hasNext: () => false, subscribe: () => () => {} } } });
  const result = await contract.execute("workspace.file.open", {});
  assert.equal(picked, 1);
  assert.equal(result.verification.supported, false, "cancel/picker dispatch must not claim playback success");
  contract.destroy();
});

test("Media open-file uses shared resource picker and not a missing FileManager RPC", async () => {
  const calls = [];
  const app = {
    showFileSelectorDialog: async (...args) => { calls.push(args); return "/media/song.flac"; },
    playback: { playTrack: async path => calls.push(["play", path]) },
    log: { error: () => assert.fail("picker should not fail") }
  };
  await OsMediaApp.prototype.openNativeFileDialog.call(app);
  assert.equal(calls[0][0], "open-file");
  assert.ok(calls[0][1].includes(".flac"));
  assert.deepEqual(calls[1], ["play", "/media/song.flac"]);
  calls.length = 0;
  app.showFileSelectorDialog = async () => null;
  await OsMediaApp.prototype.openNativeFileDialog.call(app);
  assert.equal(calls.length, 0, "cancel must not start playback");
});

test("Media reveal only accepts local paths and local file URIs", () => {
  assert.equal(localMediaPath({ resource_path: "/music/song.mp3" }), "/music/song.mp3");
  assert.equal(localMediaPath({ sourceUri: "file:///music/My%20Song.mp3" }), "/music/My Song.mp3");
  assert.equal(localMediaPath({ sourceUri: "https://radio.example/live" }), null);
  assert.equal(localMediaPath({ sourceUri: "file://remote.example/music/song.mp3" }), null);
  assert.equal(localMediaPath({ sourceUri: "relative/song.mp3" }), null);
});
