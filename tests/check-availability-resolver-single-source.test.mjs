// The static check keeps one availability resolver: "live or installed?" is answered by
// helpers/availability.js, never by a new read of the installed marker or environment.media.
import test from "node:test";
import assert from "node:assert/strict";
import { scan, MEDIA_SOURCES } from "../scripts/check-availability-single-source.mjs";

const APP = "subsystems/web-runtime/apps/example/src/server/services/Thing.js";
const ROOT1 = "mkosi.extra/usr/lib/appmage/appmage_dbus_server/thing.py";

test("a new direct read of the installed marker or environment.media is refused", () => {
  const cases = [
    [APP, 'const live = !existsSync("/var/lib/appmage/provisioning/installed.json");'],
    [APP, "if (snapshot.environment.media === \"live\") return;"],
    [APP, "if (snapshot?.environment?.media !== \"installed\") hide();"],
    [ROOT1, 'MARKER = pathlib.Path("/var/lib/appmage/provisioning/installed.json")'],
    [ROOT1, 'live = static["environment"]["media"] == "live"'],
    [ROOT1, 'live = static["environment"].get("media") == "live"'],
    ["mkosi.extra/usr/lib/appmage/appmage-new-helper", '[[ -f /var/lib/appmage/provisioning/installed.json ]] && exit 0'],
  ];
  for (const [file, line] of cases) assert.equal(scan(file, `const a = 1;\n${line}\n`).length, 1, line);
});

test("the resolver, the marker's writer and the listed pre-session consumers may read it", () => {
  for (const file of MEDIA_SOURCES.keys()) {
    assert.deepEqual(scan(file, 'x = "/var/lib/appmage/provisioning/installed.json"\ny = s.environment.media\n'), [], file);
  }
  assert.ok(MEDIA_SOURCES.has("subsystems/web-runtime/apps/system-ui-server/src/server/helpers/availability.js"));
  for (const [file, why] of MEDIA_SOURCES) assert.ok(why.length > 10, `${file} says why`);
});

test("an explicit reason lets a non-decision through; host tooling under scripts/ is not scanned", () => {
  assert.deepEqual(scan(APP, '// availability-single-source: the installer daemon\'s own guard, not an availability decision\nconst M = "/var/lib/appmage/provisioning/installed.json";'), []);
  assert.deepEqual(scan("scripts/lib/some-e2e.sh", "test -f /var/lib/appmage/provisioning/installed.json"), []);
});
