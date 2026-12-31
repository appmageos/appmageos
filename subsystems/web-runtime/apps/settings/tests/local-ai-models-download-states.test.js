// Settings → AI Models says "Waiting for the internet connection" while a model download
// pauses for the network (it resumes by itself), and words a failure from its code: a plain,
// translated sentence, never a URL or tool output.
import test from "node:test";
import assert from "node:assert/strict";
import LocalAiModelsPanel from "../src/client/components/panels/LocalAiModelsPanel.js";

function panel() {
  const p = new LocalAiModelsPanel();
  p.shell = { t: (key) => `⟦${key}⟧` };
  return p;
}

const base = { id: "qwen3-1.7b", kind: "llm", quant: "Q4_K_M", ramRequiredMB: 1300, runnable: true, qualityTier: "fast" };

test("a download waiting for the network says so, translated, and keeps the panel refreshing", () => {
  const html = panel()._renderRow({ ...base, state: "downloading", phase: "waiting-for-network" });
  assert.match(html, /⟦Waiting for the internet connection⟧/);
  assert.doesNotMatch(html, /Downloading/);
  assert.match(html, /lam-badge-downloading/); // the poll loop keeps running and sees the resume
});

test("a coded download failure shows its translated sentence, with Retry", () => {
  const html = panel()._renderRow({ ...base, state: "error", errorCode: "not-found", errorReason: "The file is no longer available from its download source." });
  assert.match(html, /⟦The file is no longer available from its download source\.⟧/);
  assert.match(html, /lam-download-btn/);
});

test("a plain downloading row is unchanged", () => {
  const html = panel()._renderRow({ ...base, state: "downloading", phase: "downloading" });
  assert.match(html, /⟦Downloading⟧/);
});

test("a model that could not be deleted says why, translated", async () => {
  for (const [code, words] of [["MODEL_OF_ANOTHER_ACCOUNT", /^⟦Another account on this computer downloaded this model/], ["OTHER", /^⟦The model could not be deleted/]]) {
    const p = panel();
    const shown = [];
    const button = { dataset: { id: base.id, confirm: "1" }, addEventListener(_type, run) { this.click = run; } };
    const container = { isConnected: false, querySelector: () => null, querySelectorAll: (selector) => (selector === ".lam-delete-btn" ? [button] : []) };
    const shell = Object.assign(p.shell, {
      log: { warn() {} },
      rpc: async (method) => { if (method === "LocalModelsRpc.deleteModel") throw Object.assign(new Error("server words"), { code }); return { hardware: {}, models: [] }; },
      alertDialog: async (text, options) => shown.push([text, options.title]),
    });
    await p.bindEvents(shell, container);
    await button.click();
    assert.equal(shown.length, 1);
    assert.match(shown[0][0], words);
    assert.equal(shown[0][1], "⟦Could not delete⟧");
  }
});

test("downloading and waiting rows offer a translated Cancel", () => {
  for (const phase of ["downloading", "waiting-for-network"]) {
    const html = panel()._renderRow({ ...base, state: "downloading", phase });
    assert.match(html, /class="btn btn-sm btn-outline-secondary lam-cancel-btn" data-id="qwen3-1.7b">⟦Cancel⟧</, phase);
  }
});

test("a voice that is no longer offered says so and names the new default, and can still be deleted", () => {
  const html = panel()._renderRow({ ...base, id: "piper-en-single", kind: "tts", state: "downloaded", retired: { replacedBy: "piper-en-ljspeech" } });
  assert.match(html, /⟦This voice still works but is no longer offered\. A new default voice is available: \{name\}⟧/);
  assert.match(html, /lam-delete-btn/);
  assert.doesNotMatch(panel()._renderRow({ ...base, state: "downloaded", retired: null }), /no longer offered/);
});

test("a limit on the use of a model stands in its row before the download, with the terms; the credits name every model", () => {
  const rights = { license: "Open <1>", source: "https://example.org/l", data: { about: "Texts", source: "https://example.org/d", published: false }, credits: ["Someone (CC BY 4.0)"],
    limits: [{ kind: "research-data", name: "Study", source: "https://example.org/s" }, { kind: "revenue", name: null, source: "https://example.org/r" }] };
  const p = panel();
  p.shell.t = (key, words = {}) => key.replace(/\{(\w+)\}/gu, (all, name) => words[name] ?? all);
  const row = p._renderRow({ ...base, state: "not-downloaded", rights });
  assert.match(row, /lam-download-btn/);
  assert.match(row, /only be used for research \(Study\)/);
  assert.match(row, /may not use this model commercially/);
  assert.match(row, /data-address="https:\/\/example\.org\/r"/);
  assert.match(row, /Open &lt;1&gt;/);
  const credits = p._renderCredits([{ ...base, rights }, { id: "built-in", rights: { ...rights, limits: [] } }]);
  assert.match(credits, /Thanks to: Someone \(CC BY 4\.0\)/);
  assert.match(credits, /built-in/);
  assert.match(credits, /say in detail/);
});
