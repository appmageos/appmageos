import { OsMediaApp } from "../../src/client/components/OsMediaApp.js";

export function mediaComponent(config = {}) {
  const previous = { document: globalThis.document, window: globalThis.window };
  globalThis.document = { getElementById: () => null, createElement: () => ({}), head: { appendChild() {} }, removeEventListener() {} };
  globalThis.window = undefined;
  let component;
  try { component = new OsMediaApp(config); }
  finally { globalThis.document = previous.document; globalThis.window = previous.window; }
  const destroy = component.destroy.bind(component);
  component.destroy = () => {
    const saved = { document: globalThis.document, window: globalThis.window };
    globalThis.document = { removeEventListener() {} };
    globalThis.window = { removeEventListener() {} };
    try { return destroy(); }
    finally { globalThis.document = saved.document; globalThis.window = saved.window; }
  };
  return component;
}

export function mediaContract({ playbackController, workspaceController, workspaceState }, component = mediaComponent()) {
  component.playback = playbackController;
  component.playbackState = playbackController.state;
  component.queue = playbackController.queue;
  component.workspace = workspaceController;
  component.workspaceState = workspaceState;
  component.initializeCapabilities();
  component.markCapabilitiesReady();
  return component.applicationContract;
}
