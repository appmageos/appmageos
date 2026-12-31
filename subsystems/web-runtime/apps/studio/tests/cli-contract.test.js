// Every parameter `os-cfg studio` sends must be accepted by the strict RPC
// schema (caught live: `narrate --style` was rejected as "parameters are invalid").
import { test, expect } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { agentSource } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

const ROOT = path.resolve(import.meta.dir, "../../../../..");

// Every os-cfg studio command is defined once (system-ui-server commands/cli/studio.js); os-cfg.js
// itself only polls jobs. A StudioRpc call written there by name is a second definition.
test("os-cfg.js calls no Studio RPC by name except to poll a job", async () => {
  const cli = await readFile(path.join(ROOT, "subsystems/web-runtime/apps/system-ui-server/src/bin/os-cfg.js"), "utf8");
  const named = [...cli.matchAll(/studioCall\('(\w+)'|StudioRpc\.(\w+)/g)].map(m => m[1] || m[2]);
  expect(named.filter(m => m !== "renderStatus")).toEqual([]);
});

// The commands os-cfg and the Assistant's os tool share (system-ui-server commands/cli/studio.js):
// every key their params send, with every option given, must be in the strict RPC schema.
test("the shared studio commands send only keys the Studio RPC schemas accept", async () => {
  const { STUDIO_CLI } = await import("../../system-ui-server/src/server/ai/commands/cli/studio.js");
  const { optionName, argName } = await import("../../system-ui-server/src/server/ai/commands/cli/CliGroup.js");
  const rpc = (await agentSource("rpc"));
  const schemas = new Map(rpc.methods.filter(m => m.class === "StudioRpc").map(m => [m.method, m.schemaExpression ?? ""]));
  const sample = { formats: "wide:1920x1080", at: "0.5,0.5", ops: "[]", exporter: "{}", params: "{}", burnIn: "yes", state: "on", within: "0,0,1,0.5", tilt: "1,2,3",
    off: "1-2", ranges: "1-2:3,mark-b:2", set: ["level=-18"], marks: "[]", keys: "[]", data: "{}", from: "0.1,0.2", to: "0.3,0.4" };
  const regionSample = { from: "scene:intro", to: "clip:c1@end+0.5" };
  const problems = [];
  for (const [name, spec] of Object.entries(STUDIO_CLI.commands)) {
    for (const preview of [false, true]) {
      const input = {};
      for (const a of spec.args || []) input[argName(a).name] = sample[argName(a).name] ?? "x";
      for (const o of spec.options || []) {
        const { name: n, value, negate } = optionName(o.flag);
        input[n] = (name.startsWith("region ") ? regionSample[n] : undefined) ?? sample[n] ?? (negate ? false : !value ? true : o.type === "number" ? "1" : o.type === "list" ? "a,b" : "x");
      }
      input.preview = preview;
      if (spec.surface === "cli-only") continue;
      if (name === "patch") delete input.file;
      if (name === "music") delete input.lyricsFile;
      const params = await spec.params(input, { path: p => `/abs/${p}` });
      const method = typeof spec.rpc === "function" ? spec.rpc(input) : spec.rpc;
      const schema = schemas.get(method);
      if (schema === undefined) { problems.push(`${name}: no StudioRpc.${method}`); continue; }
      for (const k of Object.keys(params)) if (!new RegExp(`\\b${k}\\s*:`).test(schema)) problems.push(`${name} -> ${method}: sends "${k}" but the schema has no such key`);
    }
  }
  expect(problems).toEqual([]);
});

// f8ceac56 added --no-motion-blur, --ducking and --master to os-cfg studio render; the shared definition
// carries them to both sides, in the exporter parameters the render settings read.
test("studio render's render settings reach the exporter, on os-cfg and in the Assistant", async () => {
  const { STUDIO_CLI } = await import("../../system-ui-server/src/server/ai/commands/cli/studio.js");
  const render = STUDIO_CLI.commands.render;
  expect(render.options.map(o => o.flag)).toEqual(expect.arrayContaining(["--no-motion-blur", "--ducking <mode>", "--master <mode>"]));
  expect(render.params({ project: "p", motionBlur: false, ducking: "sidechain", master: "off", exporter: '{"crf":20}' }).exporter)
    .toEqual({ crf: 20, motionBlur: false, ducking: "sidechain", master: "off" });
  expect(render.params({ project: "p", motionBlur: true }).exporter).toBeUndefined();
});
