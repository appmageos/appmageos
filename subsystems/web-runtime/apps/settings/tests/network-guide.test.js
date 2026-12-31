// The guide described a page for a fixed address that Settings never had. What the guide says and what the page can do stay together.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";

const at = (path) => new URL(path, import.meta.url);
const read = (path) => readFile(at(path), "utf8");

test("the network guide offers a fixed address only when the page can set one", async () => {
  const [page, guide] = await Promise.all([read("../src/client/components/panels/NetworkPanel.js"), read("../docs/panels/network.md")]);
  assert.equal(page.includes("saveNetworkInterfaceConfig"), false, "the page can set an address now: describe it in docs/panels/network.md and change this test");
  assert.match(guide, /can't be set in Settings/u);
  assert.doesNotMatch(guide, /Toggle|Specify custom|Static IP configuration/u);
});

test("the network guides name no program this system doesn't have", async () => {
  const user = "../../../../../project/docs/user/";
  const files = [...(await readdir(at("../docs/panels/"))).map((name) => `../docs/panels/${name}`), `${user}troubleshooting/network.md`];
  for (const file of files.filter((name) => name.endsWith(".md"))) assert.doesNotMatch(await read(file), /nmcli|NetworkManager/u, file);
});
