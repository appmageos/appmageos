import { ScreenshotTool } from "../../src/client/components/ScreenshotTool.js";

// Exercise the real component fields and shared executor, not a copied registry.
export function createScreenshotTool(appClient = {}, config = {}) {
  const component = new ScreenshotTool(appClient, config);
  component.initializeCapabilities();
  component.markCapabilitiesReady();
  return component;
}

export function screenshotContract(model) {
  const component = new ScreenshotTool({});
  component.model.destroy();
  component.model = model;
  component.initializeCapabilities();
  component.markCapabilitiesReady();
  return component.applicationContract;
}
