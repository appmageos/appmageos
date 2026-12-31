import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

// Nothing the system shows loads code, fonts or pictures from a public server: it works offline, and opening an app tells nobody.

const ROOT = path.resolve(import.meta.dirname, "../../../../..");
const HOST = "subsystems/web-runtime/experience-host";
const SERVERS = /(?:unpkg\.com|jsdelivr\.net|cdnjs\.cloudflare\.com|cdn\.babylonjs\.com|assets\.babylonjs\.com|fonts\.googleapis\.com|fonts\.gstatic\.com|ajax\.googleapis\.com|esm\.sh|cdn\.skypack\.dev|code\.jquery\.com|use\.fontawesome\.com|kit\.fontawesome\.com|use\.typekit\.net|cdn\.tailwindcss\.com|threejs\.org|cdn\.plot\.ly|cdn\.socket\.io)/gu;

/** Bundles of others that still hold such addresses, with the reason why nothing asks them. */
const KNOWN = {
  "subsystems/web-runtime/apps/office/src/client/vendor/entry-writer.js": "its font loader is switched off (office-no-outside-servers.test.js)",
  "subsystems/web-runtime/apps/office/src/client/vendor/entry-writer.css": "a comment that says the imports are gone",
  [`${HOST}/assets/babylon.bundle.js`]: "Babylon's defaults, replaced by build-tools/entry.js (below)",
  [`${HOST}/assets/vendor/babylon.ktx2Decoder.js`]: "defaults, replaced by the addresses that entry.js gives"
};

const files = async (...patterns) => (await promisify(execFile)("git", ["ls-files", "-z", "--", ...patterns], { cwd: ROOT, maxBuffer: 1 << 26 })).stdout.split("\0").filter(Boolean);

test("no app, page or style sheet names a public server for code, fonts or pictures", async () => {
  const shipped = (await files("subsystems", "mkosi.extra")).filter(name => /\.(?:[cm]?js|css|html?|svg|json|rs|py)$/u.test(name) && !/(?:^|\/)(?:tests?|docs|build-tools|node_modules|smoke-tests|benches)\//u.test(name) && !/\.test\.[cm]?js$|(?:package-lock|bun)\b.*$/u.test(path.basename(name)));
  assert.ok(shipped.length > 500, "the files were found");
  const found = [], seen = new Set();
  for (const name of shipped) {
    const servers = (await readFile(path.join(ROOT, name), "utf8").catch(() => "")).match(SERVERS);
    if (!servers) continue;
    if (KNOWN[name]) seen.add(name); else found.push(`${name}: ${[...new Set(servers)].join(", ")}`);
  }
  assert.deepEqual(found, [], "ship the file with the app instead");
  assert.deepEqual(Object.keys(KNOWN).filter(name => !seen.has(name)), [], "no longer needed in the list of exceptions");
});

test("Experiences read compressed models and textures with decoders of this computer", async () => {
  const entry = await readFile(path.join(ROOT, HOST, "build-tools/entry.js"), "utf8"), bundle = await readFile(path.join(ROOT, HOST, "assets/babylon.bundle.js"), "utf8");
  const names = [...entry.matchAll(/decoder\("([^"]+)"\)/gu)].map(match => match[1]);
  assert.equal(new Set(names).size, 14);
  for (const name of names) {
    assert.ok((await stat(path.join(ROOT, HOST, "assets/vendor", name))).size > 1000, name);
    assert.ok(bundle.includes(`"${name}"`), `${name}: build the bundle again (npm run build in ${HOST}/build-tools)`);
  }
  assert.match(bundle, /\.ScriptBaseUrl=\w+\.AssetBaseUrl=/u, "whatever else Babylon asks for stays on this computer");
});
