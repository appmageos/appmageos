// Launcher search: open windows (Enter switches to the window) and clipboard history (Enter copies
// the entry again; the history service never keeps password-manager secrets).
import test from "node:test";
import assert from "node:assert/strict";
import { OmniSearchRegistry } from "../src/server/search/OmniSearchRegistry.js";
import { WindowsSearchProvider, windowScore } from "../src/server/search/providers/WindowsSearchProvider.js";
import { ClipboardSearchProvider, clipboardMatches } from "../src/server/search/providers/ClipboardSearchProvider.js";

const services = (map) => ({ getService: async (name) => map[name] ?? null });

test("both providers are registered in the launcher search", async () => {
  const registry = new OmniSearchRegistry(services({}));
  await registry.initialize({ providers: {} });
  assert.ok(registry.getProvider("windows"));
  assert.ok(registry.getProvider("clipboard"));
});

test("open windows match by title or app; the Assistant's window is left out; Enter brings one forward", async () => {
  const actions = [];
  const windows = {
    listWindows: async () => [
      { id: "w1", appId: "org.appmage.Mail", title: "Inbox - Mail", minimized: true },
      { id: "w2", appId: "org.appmage.TextEditor", title: "invoice-2026.txt", minimized: false },
      { id: "w3", appId: "org.appmage.Agent", title: "Mail helper", minimized: false },
    ],
    performWindowAction: async (a) => { actions.push(a); return { ok: true }; },
  };
  const provider = new WindowsSearchProvider(services({ DesktopWindowService: windows }));
  const mail = await provider.search("mail");
  assert.deepEqual(mail.map((r) => r.payload.windowId), ["w1"]);
  assert.match(mail[0].subtitle, /minimized/u);
  assert.deepEqual((await provider.search("invoice")).map((r) => r.payload.windowId), ["w2"]);
  assert.deepEqual(await provider.search("m"), [], "one letter is too little");
  await provider.execute(mail[0]);
  assert.deepEqual(actions, [{ id: "w1", action: "unminimize" }, { id: "w1", action: "activate" }]);
  assert.equal(windowScore({ title: "Inbox", appId: "org.appmage.Mail" }, "zzz"), 0);
});

test("clipboard history: 'clipboard' lists the latest, words match copied text, Enter copies it again", async () => {
  const restored = [];
  let reads = 0;
  const clipboard = {
    history: async () => { reads += 1; return { ok: true, items: [
      { id: "9", preview: "ssh-ed25519 AAAA laptop", kind: "text" },
      { id: "8", preview: "[[ binary data 12 KiB png 640x480 ]]", kind: "image" },
      { id: "7", preview: "Meeting at 10:30 in room B", kind: "text" },
    ] }; },
    restore: async ({ id }) => { restored.push(id); return { ok: true, verified: true, id }; },
  };
  const provider = new ClipboardSearchProvider(services({ ClipboardService: clipboard }));
  assert.deepEqual((await provider.search("clipboard")).map((r) => r.payload.clipId), ["9", "8", "7"]);
  const meeting = await provider.search("meeting");
  assert.deepEqual(meeting.map((r) => r.payload.clipId), ["7"]);
  assert.equal(reads, 1, "the history is read once for several keystrokes");
  await provider.execute(meeting[0]);
  assert.deepEqual(restored, ["7"]);
  assert.deepEqual(clipboardMatches([{ id: "1", preview: "ab", kind: "text" }], "ab"), [], "under three letters: nothing");
  assert.deepEqual(clipboardMatches([{ id: "8", preview: "[[ binary data ]]", kind: "image" }], "binary"), [], "pictures only through 'clipboard'");
});

test("a failed copy is an error, not a success", async () => {
  const provider = new ClipboardSearchProvider(services({ ClipboardService: { restore: async () => ({ ok: false, code: "CLIPBOARD_WRITE_FAILED", error: "no display" }) } }));
  await assert.rejects(provider.execute({ payload: { clipId: "3" } }), { code: "CLIPBOARD_WRITE_FAILED" });
});
