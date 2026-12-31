// On a release image the session server is closed to the account's other programs (session/undumpable.js), so a program that
// it starts can't go through /proc/<its pid>. Tests and development images don't show that. These run in a closed process.
import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const server = (file) => JSON.stringify(new URL(`../../../system-ui-server/src/server/${file}`, import.meta.url).href);
const undumpable = JSON.stringify(new URL("../../src/session/undumpable.js", import.meta.url).href);
/** Runs `code` (with `folder`) in a process that has closed itself, and gives what it returns. */
async function closed(folder, code, environment = {}) {
  const program = `const { makeUndumpable } = await import(${undumpable});
if (!await makeUndumpable({ developmentMarker: "/nonexistent/development-mode" })) throw new Error("not closed");
const folder = ${JSON.stringify(folder)};
const answer = await (async () => { ${code} })();
process.stdout.write("\\nANSWER " + JSON.stringify(answer) + "\\n"); process.exit(0);`;
  const child = Bun.spawn(["bun", "-e", program], { stdout: "pipe", stderr: "pipe", env: { ...process.env, APPMAGE_TEST_ENV: "1", ...environment } });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const line = out.split("\n").find((text) => text.startsWith("ANSWER "));
  if (!line) throw new Error(`${out}\n${err}`);
  return JSON.parse(line.slice(7));
}
async function inFolder(work) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "appmage-closed-"));
  try { await work(folder); } finally { await rm(folder, { recursive: true, force: true }); }
}

test("a search in Files starts in the folder that is searched", () => inFolder(async (folder) => {
  await writeFile(path.join(folder, "found.txt"), "x");
  // A shell stands in for the search program, which not every test machine has. Everything before it is the real start.
  expect(await closed(folder, `
    const { FileSearchSession } = await import(${server("helpers/file-search-session.js")}), { spawn } = await import("node:child_process");
    const instead = ["sh", "-c", "test -f found.txt && printf 'found.txt\\\\0'"];
    const spawnChild = (command, args, options) => (command === "fd" ? spawn(instead[0], instead.slice(1), options) : spawn(command, [...args.slice(0, args.indexOf("fd")), ...instead], options));
    const session = new FileSearchSession({ emit: () => true }, { retainMs: 5000, spawnChild });
    await session.start({ searchId: "search-closed", query: "found", directoryPath: folder, searchContent: false });
    while (session.status("search-closed").phase === "running") await new Promise((done) => setTimeout(done, 10));
    const { phase, errorCode, count } = session.status("search-closed");
    return { phase, errorCode, count };`)).toEqual({ phase: "completed", errorCode: null, count: 1 });
}), 30_000);

test("moving many files to the Trash, back, and to another folder starts few helpers", () => inFolder(async (folder) => {
  const helper = fileURLToPath(new URL("../../../../../../mkosi.extra/usr/lib/appmage/appmage-file-entry.py", import.meta.url)), counting = path.join(folder, "helper.py"), started = path.join(folder, "started");
  await writeFile(counting, `import runpy, sys\nopen(${JSON.stringify(started)}, "a").write("1")\nsys.argv[0] = ${JSON.stringify(helper)}\nrunpy.run_path(sys.argv[0], run_name="__main__")\n`);
  const answer = await closed(folder, `
    const fs = await import("node:fs/promises"), { trashAll } = await import(${server("helpers/trash.js")}), { default: FileManagerRpc } = await import(${server("rpc/FileManagerRpc.js")});
    const { transferEntries } = await import(${server("helpers/background-file-transfer.js")}), { publishEntry } = await import(${server("helpers/file-entry-publication.js")});
    const starts = async () => { const { length } = await fs.readFile(folder + "/started", "utf8"); await fs.writeFile(folder + "/started", ""); return length; };
    await fs.mkdir(folder + "/a"); await fs.mkdir(folder + "/b"); await fs.mkdir(folder + "/c");
    const files = Array.from({ length: 40 }, (_, index) => folder + (index % 2 ? "/a/" : "/b/") + index);
    for (const file of files) await fs.writeFile(file, "x");
    const { results } = await trashAll(folder, files);
    const trash = [results.filter((item) => item.trashed).length, await starts()];
    const service = Object.create(FileManagerRpc.prototype);
    service.getServices = async () => ({ user: { home: folder, username: "tester" }, fileManager: {}, taskRunner: {} });
    const back = await service.restorePaths({ paths: results.map((item) => folder + "/.local/share/Trash/files/" + item.trashName) });
    const restore = [back.results.filter((item) => item.restored).length, await starts()];
    const moved = await transferEntries({ sources: files, destinationDirectory: folder + "/c", move: true, publish: publishEntry });
    return { trash, restore, move: [moved.results.filter((item) => item.state === "moved").length, await starts()] };`, { APPMAGE_TEST_FILE_ENTRY_HELPER: counting });
  expect(answer).toEqual({ trash: [40, 1], restore: [40, 2], move: [40, 1] });
}), 60_000);
