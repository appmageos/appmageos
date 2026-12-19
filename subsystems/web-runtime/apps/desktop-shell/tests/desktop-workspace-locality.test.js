import test from "node:test";
import assert from "node:assert/strict";
import { removeWorkspaceItem } from "../src/client/DesktopCanvasModel.js";

test("removing a widget affects only the active workspace even when IDs collide", () => {
  const widgets = [
    { id: "same", type: "timer", workspace: "0,0" },
    { id: "same", type: "clock", workspace: "1,0" }
  ];
  assert.deepEqual(removeWorkspaceItem(widgets, "same", "1,0", true), [
    { id: "same", type: "timer", workspace: "0,0" }
  ]);
});

test("removing launchers and groups affects only the active workspace", () => {
  const launchers = [
    { id: "org.example.App", workspace: "0,0" },
    { id: "org.example.App", workspace: "1,0" }
  ];
  const groups = [
    { id: "same-group", workspace: "0,0", items: [] },
    { id: "same-group", workspace: "1,0", items: [] }
  ];
  assert.deepEqual(removeWorkspaceItem(launchers, "org.example.App", "1,0", true), [{ id: "org.example.App", workspace: "0,0" }]);
  assert.deepEqual(removeWorkspaceItem(groups, "same-group", "1,0", true), [{ id: "same-group", workspace: "0,0", items: [] }]);
});
