import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import PtySessionService from "../src/server/services/PtySessionService.js";
import { SCROLLBAR_WIDTH, TerminalSurface } from "../src/client/components/terminal/TerminalSurface.js";

const environment = (home) => PtySessionService.prototype.buildEnvironment.call({}, { home, username: "alex", uid: 1000 }, "/bin/bash", "default");

/** An interactive bash as a tab has it, driven through its input. */
function tab(home) {
  const child = spawn("/bin/bash", ["--norc", "-i"], { env: environment(home), stdio: ["pipe", "pipe", "pipe"], detached: true });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => { output += data; });
  const ended = new Promise((resolve) => child.on("exit", resolve));
  let step = 0;
  return {
    async run(line) {
      const mark = `done-${child.pid}-${step += 1}`;
      child.stdin.write(`${line}\n printf '%s\\n' ${mark}\n`);
      for (let i = 0; i < 200 && !output.includes(`\n${mark}`) && !output.startsWith(mark); i += 1) await new Promise((next) => setTimeout(next, 25));
      assert.ok(output.includes(mark), "the command ended");
      return output;
    },
    end() { child.stdin.end(" exit\n"); return ended; }
  };
}

test("commands of two tabs are both kept, at once and after either tab has ended", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "terminal-history-"));
  try {
    await writeFile(path.join(home, ".bash_history"), "echo earlier\n");
    const first = tab(home), second = tab(home);
    await first.run("echo from-first");
    await second.run("echo from-second");
    await second.run(" echo secret-with-a-space");
    const history = () => readFile(path.join(home, ".bash_history"), "utf8");
    assert.match(await history(), /echo from-first/, "kept while the tab is still open");
    await first.end();
    await second.end();
    const kept = await history();
    for (const line of ["echo earlier", "echo from-first", "echo from-second"]) assert.ok(kept.includes(line), `${line} is kept`);
    assert.doesNotMatch(kept, /secret-with-a-space/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("the history is long enough for daily work", () => {
  const env = environment("/home/alex");
  assert.ok(Number(env.HISTSIZE) >= 10000 && Number(env.HISTFILESIZE) >= Number(env.HISTSIZE));
});

test("the scrollbar is set the way xterm draws it: by its theme and its width", () => {
  const before = [globalThis.getComputedStyle, globalThis.document];
  try {
    globalThis.getComputedStyle = () => ({ getPropertyValue: () => "" });
    for (const mode of ["dark", "light"]) {
      globalThis.document = { documentElement: { getAttribute: () => mode } };
      const theme = TerminalSurface.prototype.resolveTheme.call({});
      for (const name of ["scrollbarSliderBackground", "scrollbarSliderHoverBackground", "scrollbarSliderActiveBackground"]) assert.match(theme[name] || "", /^#[0-9a-f]{8}$/, `${name} in ${mode}`);
    }
    assert.ok(SCROLLBAR_WIDTH >= 6 && SCROLLBAR_WIDTH <= 10);
  } finally {
    [globalThis.getComputedStyle, globalThis.document] = before;
  }
});
