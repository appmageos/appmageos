// Loaded before a program (bun --preload): the calendar commands get wrong definitions, as a mistake in the source would.
import { plugin } from "bun";
import { readFile } from "node:fs/promises";

plugin({ name: "broken-command", setup(build) {
  build.onLoad({ filter: /commands\/cli\/calendar\.js$/u }, async ({ path }) => {
    const source = await readFile(path, "utf8"), at = source.indexOf("commands: {", source.indexOf("defineCliGroup({")) + "commands: {".length;
    return { loader: "js", contents: `${source.slice(0, at)}
      "too-long": { description: "${"x".repeat(101)}", risk: "read", effect: "read", to: () => ({}) },
      "json-flag": { description: "Takes an option that os-cfg keeps for itself", risk: "read", rpcClass: "CalendarRpc", rpc: "listCalendars", options: [{ flag: "--json", description: "Mine" }], params: () => ({}) },
      nothing: null,
    ${source.slice(at)}` };
  });
} });
