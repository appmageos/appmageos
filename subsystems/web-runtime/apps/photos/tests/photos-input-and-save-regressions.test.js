// Spec: docs/usage.md "Brush colours" and the Save As rule in "Usage and safety".
import test from "node:test";
import assert from "node:assert/strict";
import { PhotosModel } from "../src/client/PhotosModel.js";

test("brush colours accept #rrggbb and #rgb only, normalized to lower-case #rrggbb", () => {
  const model = new PhotosModel({ hasImage: true });
  model.setBrush({ primaryColor: "#FF8800", secondaryColor: "#0f0" });
  assert.equal(model.primaryColor, "#ff8800");
  assert.equal(model.secondaryColor, "#00ff00");
});

test("markup or non-hex colours are refused and nothing changes", () => {
  const model = new PhotosModel({ hasImage: true });
  const before = model.getState();
  for (const bad of ['"><img src onerror=alert(1)>', "red", "url(x)", "#12345", "#1234567", "", 42]) {
    assert.throws(() => model.setBrush({ primaryColor: bad }), /INVALID_COMMAND_INPUT|color/u, String(bad));
    assert.throws(() => model.setBrush({ primaryColor: "#000000", secondaryColor: bad }), /color/u, String(bad));
  }
  assert.deepEqual(model.getState(), before);
});

test("a failed Save As keeps the tab's previous name and location (docs/usage.md)", async () => {
  const { photosComponent } = await import("./helpers/photos-component-fixture.js");
  const app = photosComponent();
  const tab = { id: "t", path: "/home/u/Pictures/a.png", title: "a.png", content: "x", originalContent: "x", dirty: true };
  Object.defineProperty(app, "currentTab", { value: tab, configurable: true });
  const told = [];
  app.t = (text) => text;
  app._renderTabStrip = () => {}; app._alert = async (text) => { told.push(text); }; app.source = { width: 1, height: 1 };
  app.showFileSelectorDialog = async () => "/home/u/Pictures/b.png";
  app.encodedBase64 = async () => ({ base64: Buffer.from("img").toString("base64") });
  app.rpc = async () => { throw Object.assign(new Error("disk full"), { code: "EIO" }); };
  assert.equal((await app.saveActiveFileAs()).saved, false);
  assert.equal(told.length, 1);
  assert.equal(tab.path, "/home/u/Pictures/a.png");
  assert.equal(tab.title, "a.png");
  assert.equal(tab.dirty, true);
  app.destroy();
});
