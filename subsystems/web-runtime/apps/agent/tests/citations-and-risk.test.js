// Sources under an answer are the pages actually read; tool rows carry a risk tag.
import test from "node:test";
import assert from "node:assert/strict";
import { sourcesFromActivity, sourcesHtml } from "../src/client/components/citations.js";
import { toolRisk } from "../src/client/components/AgentMessageTimeline.js";

test("sources: only web pages that were read, deduplicated, in order", () => {
  const activity = [
    { toolName: "web_search", outcome: "executed", args: { query: "systemd sysext" } },
    { toolName: "web_fetch", outcome: "executed", args: { url: "https://www.freedesktop.org/software/systemd/man/latest/systemd-sysext.html" } },
    { toolName: "web_fetch", outcome: "refused", args: { url: "https://blocked.example/" } },
    { toolName: "web_fetch", outcome: "executed", args: { url: "https://wiki.archlinux.org/title/Systemd" } },
    { toolName: "web_fetch", outcome: "executed", args: { url: "https://wiki.archlinux.org/title/Systemd" } },
    { toolName: "web_fetch", outcome: "executed", args: { url: "file:///etc/passwd" } },
  ];
  const sources = sourcesFromActivity(activity);
  assert.deepEqual(sources.map((s) => s.host), ["freedesktop.org", "wiki.archlinux.org"]);
  const html = sourcesHtml(sources);
  assert.match(html, /data-kind="link" data-target="https:\/\/wiki\.archlinux\.org\/title\/Systemd"/u);
  assert.equal(sourcesHtml([]), "");
});

test("risk tags: from the server's class, else from the tool; plain reads are untagged", () => {
  assert.equal(toolRisk("delete_file"), "destructive");
  assert.equal(toolRisk("run_privileged"), "privileged");
  assert.equal(toolRisk("read_file"), null);
});
