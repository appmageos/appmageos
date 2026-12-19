import { OsSettingsApp } from "../../src/client/components/OsSettingsApp.js";
export function settingsComponent() {
  const saved = { document: globalThis.document, window: globalThis.window, location: globalThis.location };
  globalThis.document = { getElementById: () => null, createElement: () => ({}), head: { appendChild() {} }, removeEventListener() {} };
  globalThis.window = { innerWidth: 1200, addEventListener() {}, removeEventListener() {} };
  globalThis.location = { search: "" };
  let component;
  try { component = new OsSettingsApp({}); } finally { Object.assign(globalThis, saved); }
  const destroy = component.destroy.bind(component);
  component.destroy = () => {
    const prior = globalThis.document;
    globalThis.document = { removeEventListener() {} };
    try { return destroy(); } finally { globalThis.document = prior; }
  };
  return component;
}
