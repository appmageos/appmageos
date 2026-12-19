// Routine, per-request messages stay out of the journal at the default (info) level, and a failure that
// repeats on a timer is logged once (structured-logging-standard.md, "Log and write budget").
// Measured on VM `manual`, 2026-12-17: these lines were the top of the session server's journal output.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => fs.readFile(path.resolve(here, "..", rel), "utf8");

const ROUTINE = [
  ["src/server/services/KeyringService.js", /getDatabases/u],
  ["src/server/services/IconService.js", /Downloading remote icon/u],
  ["src/server/services/DesktopAppRegistryService.js", /Refreshing app registry/u],
  ["src/server/services/DesktopAppRegistryService.js", /Scanning directory for \.desktop files/u],
  ["src/server/services/DesktopAppRegistryService.js", /Found \$\{(?:files|entries)\.length\} files/u],
  ["src/server/services/DesktopAppRegistryService.js", /Directory does not exist/u],
  ["src/server/ai/providers/DeepgramProvider.js", /SpeechStarted event received/u],
  ["../user-session-server/src/session/SessionServer.js", /\[Session\] Connection (?:opened|closed)/u],
];

test("routine per-request messages are logged at debug, not info or warn", async () => {
  for (const [file, pattern] of ROUTINE) {
    const lines = (await read(file)).split("\n").filter((line) => pattern.test(line) && /\blog(?:ger)?\.(?:info|warn|debug)\b/u.test(line));
    assert.ok(lines.length > 0, `${file}: ${pattern} still logged somewhere`);
    for (const line of lines) assert.match(line, /\.debug\b/u, `${file}: ${line.trim()}`);
  }
});

test("KeyringService does not log home paths", async () => {
  const src = await read("src/server/services/KeyringService.js");
  assert.doesNotMatch(src, /log\.\w+\([^)]*registeredKeyrings\.map\(k => k\.path\)/u);
});

test("an App Center repository that cannot be synchronized is reported once per reason, not on every browse", async () => {
  const { SystemSource } = await import("../src/server/services/app-center/SystemSource.js");
  const warnings = [];
  const center = {
    log: { warn: (m) => warnings.push(m) },
    readState: async () => ({}),
    defaultRepositories: () => [{ id: "appmage-system", provider: "appmage", enabled: true }],
  };
  const source = Object.create(SystemSource.prototype);
  Object.assign(source, { center, bundledThemeIds: async () => new Set(), loadAppMageCatalog: async () => { throw new Error("Connect to your AppMage Account"); } });
  for (let i = 0; i < 4; i += 1) await source.browse("").catch(() => {});
  assert.equal(warnings.length, 1);
});
