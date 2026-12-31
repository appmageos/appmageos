// The Assistant's window as a person sees it, laid out by a real browser engine at 1200 and 400 px in English, Tamil
// and Arabic: the welcome, a conversation with file chips, a message being written with files, and the list with the
// Draft mark and the dot of a conversation that is still working. Nothing leaves the window, is cut off or overlaps.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { findWebKit, findChrome } from "../../system-ui-server/tests/helpers/titlebar-layout.js";
import { hasLetters, inBrowser } from "../../system-ui-server/tests/helpers/app-in-browser.js";

const script = `
  const now = Date.now(), long = "/home/u/Documents/A very long name of a file that nobody would shorten by hand, version 12.spreadsheet.ods";
  const threads = [
    { threadId: "working", title: "Compare the three laptop offers and draft a reply to the seller", updatedAt: now - 1000, messageCount: 2, pinned: true, unreadCount: 3 },
    { threadId: "writing", title: "Plan the trip to the mountains with everybody from the office", updatedAt: now - 7200_000, messageCount: 2, draft: "Which of these" },
    { threadId: "old", title: "Taxes", updatedAt: now - 40 * 86400_000, messageCount: 2, starred: true },
  ];
  const files = ["/home/u/plan.pdf", long, "/home/u/photo.png"];
  answers.rpc = async (method, params) => ({
    "AiAgentRpc.getAgentSettings": { enabled: true, name: "Assistant", assistantAvailable: true, readiness: { chat: true, voice: true }, sttAvailable: true, sttRealtimeAvailable: true, voiceMode: { available: true, missing: [] } },
    "AiAgentRpc.listBackends": [{ id: "cloud" }],
    "AiAgentRpc.listThreadPage": { threads: structuredClone(threads), total: threads.length },
    "AiAgentRpc.getHistoryPage": params.threadId === "writing" || params.threadId === "working" ? { oldestSeq: 1, hasMore: false, messages: [
      { id: params.threadId + "1", seq: 1, role: "user", content: "Summarize a web page" + "\\n[File: " + files[0] + "]\\n[File: " + long + "]" },
      { id: params.threadId + "2", seq: 2, role: "assistant", content: "**OK** https://example.com/a/very/long/path/that/never/breaks/naturally/at/all/in/a/narrow/window" }] } : { messages: [], oldestSeq: null, hasMore: false },
    "AiAgentRpc.getDraft": params.threadId === "writing" ? { text: "Which of these", files, held: [], revision: 1 } : null,
    "AiAgentRpc.saveDraft": { revision: 2, preview: "Which of these", arrived: [] },
    "AiAgentRpc.listSubAgents": { agents: [] },
    "AiAgentRpc.getActiveTurnStatus": { status: "idle" },
    "AiAgentRpc.chat": method === "AiAgentRpc.chat" ? new Promise(() => {}) : null,
  })[method] ?? null;
  const app = await open(), root = document.querySelector(".oas-root"), found = {};
  await until(() => document.querySelector(".aga-empty"), "the welcome"); await wait(200);
  found.welcome = problems(root);
  await app.switchThread("working");
  app.composer.textarea.value = "?"; app.composer.textarea.dispatchEvent(new Event("input", { bubbles: true })); app.composer._submit();
  await until(() => document.querySelector(".aga-send-btn.stop"), "Stop"); await wait(150);
  found.working = problems(root);
  await app.switchThread("writing");
  await until(() => document.querySelectorAll(".aga-composer .aga-file").length === 3, "the chips of the message being written"); await wait(200);
  found.writing = problems(root);
  if (innerWidth < 680) { await app.setConversationListShown({ open: true }); await wait(200); }
  found.list = problems(app.sidebar.container);
  const at = (el) => { if (!el) return null; const b = el.getBoundingClientRect(), over = document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2); return { width: Math.round(b.width), left: Math.round(b.left), right: Math.round(b.right), onTop: el.contains(over) }; };
  const shown = {
    dot: at(document.querySelector(".aga-sidebar-working")), draft: at(document.querySelector(".aga-sidebar-draft")),
    titles: [...document.querySelectorAll(".aga-sidebar-item-title")].map((el) => at(el).width), list: at(app.sidebar.container),
    messageChips: document.querySelectorAll(".aga-bubble .aga-file").length, writtenChips: [...document.querySelectorAll(".aga-composer .aga-file")].map((el) => at(el).width),
  };
  if (innerWidth < 680) await app.setConversationListShown({ open: LIST_ON_STILL });
  return { found, shown };
`;

const browser = await findWebKit() || await findChrome();
for (const language of ["en", "ta", "ar"]) {
  const skip = !browser ? "no WebKitGTK with wayfire, and no Chrome" : !await hasLetters(language) && `no font here has the letters of ${language}`;
  for (const width of [1200, 400]) {
    test(`the Assistant's window fits: ${language}, ${width} px`, { skip, timeout: 180_000 }, async () => {
      const stills = process.env.LAYOUT_STILLS || null;
      if (stills) await mkdir(stills, { recursive: true });
      const look = (list) => inBrowser(browser, { app: "agent", className: "OsAgentApp", language, width, script: script.replace("LIST_ON_STILL", String(list)), still: stills && join(stills, `assistant-${language}-${width}${list ? "-list" : ""}.png`) });
      if (stills && width < 680) await look(true);
      const { found, shown, missing } = await look(false);
      assert.deepEqual(found, { welcome: [], working: [], writing: [], list: [] }, JSON.stringify(shown));
      assert.ok(shown.dot?.onTop && shown.dot.width === 8, `the dot is there: ${JSON.stringify(shown)}`);
      assert.ok(shown.draft?.onTop, `the Draft mark is there: ${JSON.stringify(shown)}`);
      for (const mark of [shown.dot, shown.draft]) assert.ok(mark.left >= shown.list.left && mark.right <= shown.list.right, `inside the list: ${JSON.stringify(shown)}`);
      assert.ok(Math.min(...shown.titles) >= 60, `a title keeps room beside its marks: ${JSON.stringify(shown.titles)}`);
      assert.equal(shown.messageChips, 2);
      assert.equal(shown.writtenChips.length, 3);
      assert.deepEqual(missing, [], "every word has a translation");
    });
  }
}
