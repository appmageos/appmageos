// A search leaves protected places out also when it starts at a link: what counts is where the folder really is.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentToolRegistry } from "../src/server/ai/tools/AgentToolRegistry.js";
import { linkedPlaces } from "../src/server/ai/permissions/ProtectedPlaces.js";
import { FileSearchSession, searchArguments } from "../src/server/helpers/file-search-session.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {}, event() {} };
const missing = (tool) => !Bun.which(tool);
const REQUIRED = process.env.APPMAGE_RELEASE_CHECKS === "1"; // then nothing is skipped
let root, home, short, homeLink, oldHome, realHomedir;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "appmage-search-link-")));
  home = path.join(root, "people/u"); short = path.join(home, "Documents/short"); homeLink = path.join(root, "u");
  for (const folder of [".ssh", "Documents"]) fs.mkdirSync(path.join(home, folder), { recursive: true });
  fs.writeFileSync(path.join(home, ".ssh/needle-key"), "needle"); fs.writeFileSync(path.join(home, "Documents/needle.txt"), "needle");
  fs.symlinkSync(home, short); fs.symlinkSync(home, homeLink);
  oldHome = process.env.HOME; realHomedir = os.homedir;
});
afterEach(() => { os.homedir = realHomedir; process.env.HOME = oldHome; fs.rmSync(root, { recursive: true, force: true }); });
/** [what, the person's home folder as it is configured, the folder that is searched] */
const CASES = [["a link to the home folder", () => home, () => short], ["a home folder that is a link itself", () => homeLink, () => homeLink], ["its real name", () => homeLink, () => home]];

for (const [what, homeOf, folderOf] of CASES) {
  for (const [tool, searchContent] of [["fd", false], ["rg", true]]) {
    test.skipIf(missing(tool) && !REQUIRED)(`Files, by ${searchContent ? "content" : "name"}: ${what}`, async () => {
      process.env.HOME = homeOf(); os.homedir = () => homeOf();
      const session = new FileSearchSession(Object.assign(new EventEmitter(), { id: "s" }), { retainMs: 60_000 });
      session.socket.on("search-completed", () => {});
      session.emit = () => {};
      await session.start({ searchId: "search-1", query: "needle", directoryPath: folderOf(), searchContent });
      for (let i = 0; i < 500 && session.status("search-1").phase === "running"; i += 1) await Bun.sleep(20);
      const result = session.status("search-1", { limit: 10, includeContent: true });
      expect(result.phase).toBe("completed");
      expect(result.rows.map((row) => row.path)).toEqual([path.join(folderOf(), "Documents/needle.txt")]);
    });
  }
  test(`the arguments: ${what}`, async () => {
    for (const searchContent of [true, false]) {
      const { args } = searchArguments({ query: "x", directoryPath: folderOf(), realDirectory: fs.realpathSync(folderOf()), searchContent }, homeOf(), await linkedPlaces(homeOf()));
      for (const place of ["/.ssh", "/.gnupg"]) expect(args).toContain(searchContent ? `!${place}` : place); // (.gnupg does not exist yet)
    }
  });
  test.skipIf(missing("rg") && !REQUIRED)(`the Assistant: ${what}`, async () => {
    const registry = new AgentToolRegistry({ getService: async () => null, io: { emit() {} } }, quiet);
    for (const names of [true, false]) {
      const result = await registry._searchFiles({ query: "needle", path: folderOf(), names }, { threadId: "t", homeDir: homeOf(), extraRoots: new Set(), userText: "" });
      if (folderOf() === home) { expect(result.error).toContain("outside the allowed file scope"); continue; } // named differently than the home folder: asked for first
      expect(result.error).toBeUndefined();
      const lines = names ? result.files : result.matches;
      expect(lines.length).toBe(1); expect(lines[0]).toStartWith(path.join(folderOf(), "Documents/needle.txt"));
    }
  });
}
