// 2026-12-10 default, b2: the Assistant's action toast read "Launch app · org.appmage.Files". An app
// is named as people know it ("Open Files"), wherever a step names one.
import test from "node:test";
import assert from "node:assert/strict";
import { assistantActionFrom, appLabel } from "../src/server/helpers/assistant-actions.js";

const label = (toolName, args) => assistantActionFrom({ toolName, args, phase: "started" })?.label;

test("an app in an action toast is its name, not its id", () => {
  assert.equal(label("os", { cmd: "do rpc:DesktopAppRegistryRpc.launchApp", args: { appId: "org.appmage.Files" } }), "Open Files");
  assert.equal(label("os_rpc_call", { method: "DesktopAppRegistryRpc.launchApp", params: { app: "calculator" } }), "Open calculator");
  assert.equal(label("os_rpc_call", { method: "DesktopWindowRpc.placeWindow", params: { app: "org.appmage.TextEditor", slot: "left" } }), "Place window · Text Editor · left");
  assert.doesNotMatch(label("os", { cmd: "do rpc:DesktopWindowRpc.windowAction", args: { app: "org.appmage.Media", action: "minimize" } }), /org\.appmage/u);
  assert.equal(appLabel("org.appmage.Files"), "Files");
  assert.equal(appLabel("files"), "files");
});
