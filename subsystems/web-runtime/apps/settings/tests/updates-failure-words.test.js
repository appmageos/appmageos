// A failed update shows translated words for Root1's reason code, never Root1's own text.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ownGlobals } from "./helpers/own-globals.js";

ownGlobals({ window: {} });
const { default: UpdatesPanel } = await import("../src/client/components/panels/UpdatesPanel.js");
const { FAILURE_WORDS } = await import("@appmage/app-sdk/update-failure");
const ROOT = new URL("../../../../../", import.meta.url);

async function render(status) {
  const shell = {
    t: (s, p = {}) => `«${Object.entries(p).reduce((x, [k, v]) => x.replaceAll(`{${k}}`, v), s)}»`,
    escapeHtml: (s) => String(s), log: { warn() {} },
    async rpc(m) {
      if (m === "UpdateRpc.getStatus") return { state: "FAILED", mode: "installed", runningVersion: "0.3.0", targetVersion: "0.3.1", ...status };
      if (m === "UpdateRpc.getPreferences") return { preferences: {} };
      if (m === "UpdateRpc.getHistory") return { history: [] };
      return { ok: true };
    },
  };
  const container = { innerHTML: "", querySelectorAll: () => [], querySelector: () => null };
  const panel = new UpdatesPanel();
  await panel.render(shell, container); panel.destroy();
  return container.innerHTML.split('data-testid="updates-failed"')[1] || "";
}

test("every failure code Root1 can send has words, in all five languages", async () => {
  const python = await readFile(new URL("mkosi.extra/usr/lib/appmage/appmage_dbus_server/system_update.py", ROOT), "utf8");
  const codes = [...python.match(/FAILURE_CODES = frozenset\(\{([^}]*)\}/u)[1].matchAll(/"([a-z-]+)"/gu)].map((m) => m[1]);
  assert.deepEqual(codes.sort(), Object.keys(FAILURE_WORDS).sort());
  for (const language of ["en", "es", "ar", "ta", "hi"]) {
    const dict = JSON.parse(await readFile(new URL(`subsystems/web-runtime/apps/system-ui-server/src/client/i18n/${language}.json`, ROOT), "utf8"));
    for (const words of Object.values(FAILURE_WORDS)) {
      assert.ok(dict[words], `${language}: ${words}`);
      if (language !== "en") assert.notEqual(dict[words], words, `${language}: ${words}`);
    }
  }
});

test("Root1's raw text never reaches the panel", async () => {
  const html = await render({ failureCode: "verify", failureMessage: "objcopy: section '.cmdline' mentioned" });
  assert.doesNotMatch(html, /objcopy/u);
  assert.match(html, /didn't pass its safety check/u);
  assert.match(await render({ failureMessage: "EROFS" }), /Something went wrong while preparing/u);
});

test("too little space says how much is needed and free", async () => {
  assert.match(await render({ failureCode: "no-space", failureNeedBytes: 4.5e9, failureFreeBytes: 2e9 }), /needs 4\.4 GB of free space and 2\.0 GB is free/u);
});

test("an update that can never fit offers no Try again", async () => {
  assert.doesNotMatch((await render({ failureCode: "slot-too-small" })).split("</div></div>")[1] || "", /Try again/u);
  assert.match(await render({ failureCode: "download" }), /Try again»<\/button>/u);
});
