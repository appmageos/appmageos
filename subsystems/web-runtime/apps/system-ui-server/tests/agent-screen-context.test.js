import test from "node:test";
import assert from "node:assert/strict";
import { screenLine } from "../src/server/ai/catalogue/ScreenContext.js";

test("the window in front and the others, in one short line", () => {
  const line = screenLine([
    { appId: "org.appmage.Browser", title: "Acme Shop - Browser", active: true, minimized: false, running: true },
    { appId: "org.appmage.Files", title: "Documents", active: false, minimized: true, running: true },
  ]);
  assert.match(line, /in front: org\.appmage\.Browser, titled "Acme Shop - Browser"/u);
  assert.match(line, /also open: org\.appmage\.Files \(minimized\)/u);
  assert.match(line, /untrusted/u);
  assert.equal(screenLine([]), null);
  assert.ok(screenLine([{ appId: "a", title: "x".repeat(500), active: true }]).length < screenLine([{ appId: "a", title: "x", active: true }]).length + 90, "long titles are clipped");
});

test("the Assistant's own window in front: this page is the window the person was using", () => {
  const line = screenLine([
    { appId: "org.appmage.Agent", title: "Assistant", active: true, minimized: false, running: true },
    { appId: "org.appmage.Browser", title: "Green Thumb Nursery - Browser", active: false, minimized: false, running: true },
  ]);
  assert.match(line, /in front: org\.appmage\.Browser, titled "Green Thumb Nursery - Browser"/u);
  assert.doesNotMatch(line, /org\.appmage\.Agent/u);
});

test("a running Experience is named with the file that draws it and the live-change verb (SHOWCASE-create)", async () => {
  const { experienceLine } = await import("../src/server/ai/catalogue/ScreenContext.js");
  const line = experienceLine([{ id: "s1", project: "/home/p/experience/projects/default", entrypoint: "human-anatomy", status: "READY" }]);
  assert.match(line, /^\[Experience running\] human-anatomy \(session s1, ready\)/u);
  assert.match(line, /\/home\/p\/experience\/projects\/default\/src\/entrypoints\/human-anatomy\.js/u);
  assert.match(line, /runtime\.reloadModule.*entrypoints\/human-anatomy/u);
  assert.match(line, /no deploy/u);
  assert.equal(experienceLine([]), null);
  assert.equal(experienceLine([{ id: "s1", project: "/p", entrypoint: "a", status: "STOPPING" }]), null);
  assert.equal(experienceLine(null), null);
});

test("savedLoginLine scopes untrusted account metadata to the normal front Browser window", async () => {
  const { savedLoginLine } = await import("../src/server/ai/catalogue/ScreenContext.js");
  const front = { appId: "org.appmage.Browser", windowInstanceId: "w" };
  const tab = { ...front, origin: "https://example.org", profileId: "default" };
  const logins = ["alice", "bob", "c", "d-secret"].map(username => ({ username, secret: "never-send" }));
  const line = savedLoginLine({ front, tab, logins, profile: "Default" });
  assert.match(line, /\[Saved logins here\].*example.org.*Default.*alice.*bob.*untrusted/u);
  assert.doesNotMatch(line, /d-secret|never-send/u);
  for (const change of [{ incognito: true }, { windowInstanceId: "other" }]) {
    assert.equal(savedLoginLine({ front, tab: { ...tab, ...change }, logins }), null);
  }
  assert.equal(savedLoginLine({ front: { ...front, appId: "org.appmage.Files" }, tab, logins }), null);
});
