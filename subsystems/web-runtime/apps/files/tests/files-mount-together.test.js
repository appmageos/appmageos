// The Files parts mount together. One after another, the sidebar's places and drives
// and the browser's sync state waited for each other: about 400 ms of every cold open.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("the sidebar, browser and panels are created in one Promise.all, each module URL a literal", async () => {
  const source = await readFile(new URL("../src/client/components/OsFileManagerApp.js", import.meta.url), "utf8");
  const together = source.match(/await Promise\.all\(\[([\s\S]*?)\]\);/u)?.[1] || "";
  for (const part of ["FileBreadcrumbs", "FileSidebar", "FileBrowser", "FilePreviewPanel", "FilePropertiesPanel", "FileStatusBar"]) {
    assert.match(together, new RegExp(`createManagedComponent\\("${part}", [^,]+, \\{ module: new URL\\("\\./${part}\\.js", import\\.meta\\.url\\)\\.href`, "u"), `${part} mounts with the others`);
  }
  assert.doesNotMatch(source, /= await this\.createManagedComponent\("File(Sidebar|Browser)"/u, "no part waits for the one before");
});
