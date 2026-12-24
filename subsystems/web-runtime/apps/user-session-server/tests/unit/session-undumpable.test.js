import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

const program = (marker) => `const { makeUndumpable } = await import(${JSON.stringify(new URL("../../src/session/undumpable.js", import.meta.url).href)});
const done = await makeUndumpable({ developmentMarker: ${JSON.stringify(marker)} });
const { statSync, openSync, readlinkSync, readFileSync } = await import("node:fs");
const own = readlinkSync("/proc/self/fd/" + openSync("/etc/passwd", "r")) === "/etc/passwd" && readFileSync("/proc/self/mountinfo", "utf8").length > 0;
const child = Bun.spawnSync(["/bin/sh", "-c", "exit 3"]);
console.log(JSON.stringify({ done, owner: statSync("/proc/self/environ").uid, child: child.exitCode, own }));`;
const run = async (marker) => JSON.parse(await new Response(Bun.spawn(["bun", "-e", program(marker)], { stdout: "pipe" }).stdout).text());

test("the session server's memory is closed to the account's other programs, and it still starts programs", async () => {
  const closed = await run("/nonexistent/development-mode");
  expect(closed.done).toBe(true);
  expect(closed.owner).not.toBe(process.getuid()); // the kernel gives /proc/<pid> of such a process to root
  expect(closed.child).toBe(3);
  expect(closed.own).toBe(true); // it still reads its own open files and mounts
});

test("a development image keeps debugging", async () => {
  expect((await run("/proc/self/status")).done).toBe(false);
});

test("the session server does it before it opens anything", async () => {
  const main = (await readFile(new URL("../../src/session/main.js", import.meta.url), "utf8")).split("if (import.meta.main)")[1];
  expect(main.indexOf("makeUndumpable(")).toBeGreaterThan(0);
  expect(main.indexOf("makeUndumpable(")).toBeLessThan(main.indexOf("createSessionRuntime("));
});
