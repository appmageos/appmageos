// Agent usage.md, "Pictures and links in replies": a reply is shown as formatted text; nothing in it
// loads, runs or submits.
import test from "node:test";
import assert from "node:assert/strict";
import { activeMarkup, HOSTILE, withRenderer } from "../../system-ui-server/tests/helpers/untrusted-text.js";

async function render(text) {
  return withRenderer(async () => {
    const { AgentMessageTimeline } = await import("../src/client/components/AgentMessageTimeline.js");
    const timeline = Object.assign(Object.create(AgentMessageTimeline.prototype), { _rendererReady: true, _marked: globalThis.window.marked, host: { t: (key, vars = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => vars[name]) } });
    return timeline._renderMarkdown(text);
  });
}

test("a reply, and its thinking, hold no active markup", async () => {
  for (const text of [HOSTILE, `<think>${HOSTILE}</think>\n\nDone.`, `<think>${HOSTILE}`]) assert.deepEqual(activeMarkup(await render(text)), []);
});

test("a reply keeps its formatting, and a picture waits for a click", async () => {
  const html = await withRenderer(async () => {
    const { AgentMessageTimeline } = await import("../src/client/components/AgentMessageTimeline.js");
    const timeline = Object.assign(Object.create(AgentMessageTimeline.prototype), { _rendererReady: true, _marked: globalThis.window.marked, host: { t: (key, vars = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => vars[name]) } });
    return timeline._renderMarkdown("**Hi** `x`\n\n![chart](https://pics.example/c.png)");
  });
  assert.match(html, /<strong>Hi<\/strong> <code>x<\/code>/u);
  assert.match(html, /Load image from pics\.example/u);
  assert.doesNotMatch(html, /<img/u);
});
