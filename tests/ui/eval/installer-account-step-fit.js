// Installer step 2 (Your account) and Review with "Comes with you" closed fit the window without
// scrolling, signed in and signed out, on the selected install path and the portable USB path; with
// the row opened the page may scroll (the footer stays), and every choice in it is drawn: a real
// row height and full opacity (2026-12-16: the opened panel was drawn blank). Run it in the
// live installer:
//   just write --instance <n> /tmp/installer-account-step-fit.js tests/ui/eval/installer-account-step-fit.js
//   os-cfg ui eval /tmp/installer-account-step-fit.js --surface install --uid <live uid>
// It draws the screens with a stand-in account, plan and carry summary (files, settings and two
// Wi-Fi names: the tallest row; no sign-in changes, no RPC), measures every scrolling box at the
// window's size and at 760 px wide (the window is resized for a moment when the shell allows it),
// then puts the window, the account, the plan and the screen back. `ok` is false when a closed
// screen scrolls, the opened panel scrolls inside itself, or a choice in it is not drawn.
const instances = app.layoutEngine?.componentManager?.componentInstances || {};
const root = Object.values(instances).find(c => typeof c?.renderProfileForm === "function");
if (!root) return { ok: false, error: "No installer on this surface." };
const wait = ms => new Promise(r => setTimeout(r, ms));
const KEYS = ["view", "account", "choiceId", "plan", "carrySummary", "carry", "carryOpen", "keepSignedIn"];
const saved = Object.fromEntries(KEYS.map(k => [k, root[k]]));
saved.profile = { ...root.profile };
const desktop = window.webkit?.messageHandlers?.desktop;
const windowId = new URLSearchParams(location.search).get("windowInstanceId");
const original = { width: window.innerWidth, height: window.innerHeight };
let frame = null;
const resize = async (width, height) => {
  if (!desktop || !windowId) return false;
  desktop.postMessage(JSON.stringify({ action: "configure_window", id: windowId, properties: { width: width + (frame?.width || 0), height: height + (frame?.height || 0) } }));
  for (let i = 0; i < 30 && Math.abs(window.innerWidth - width) > 8; i++) await wait(100);
  await wait(300);
  frame ??= { width: width - window.innerWidth, height: height - window.innerHeight };
  return Math.abs(window.innerWidth - width) <= 8;
};
const measure = ({ open = false } = {}) => {
  const doc = document.scrollingElement || document.documentElement;
  const scrolling = [...document.querySelectorAll("*")]
    .filter(e => /(auto|scroll)/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 1)
    .map(e => ({ box: `${e.tagName.toLowerCase()}.${[...e.classList].slice(0, 2).join(".")}`, scrollHeight: e.scrollHeight, clientHeight: e.clientHeight }));
  const row = document.querySelector("[data-testid=installer-comes-with-you]")?.getBoundingClientRect();
  const panel = document.querySelector("#installer-carry-panel");
  const choices = panel ? [...panel.querySelectorAll("li, .installer-summary-region")].map(e => ({ text: e.textContent.trim().slice(0, 30),
    height: Math.round(e.getBoundingClientRect().height), opacity: Number(getComputedStyle(e).opacity), visibility: getComputedStyle(e).visibility })) : [];
  const drawn = choices.every(c => c.height > 0 && c.height < 120 && c.opacity === 1 && c.visibility === "visible");
  // Open: only the page (main) may scroll; the panel never has a scroll box of its own.
  const boxes = open ? scrolling.filter(b => !b.box.startsWith("main.")) : scrolling;
  const pageFits = open || doc.scrollHeight <= doc.clientHeight;
  return { size: `${window.innerWidth}x${window.innerHeight}`, docScrollHeight: doc.scrollHeight, docClientHeight: doc.clientHeight,
    fits: pageFits && boxes.length === 0 && (!open || (panel && choices.length > 0 && drawn)), scrolling, choices, comesWithYouHeight: row ? Math.round(row.height) : null };
};
const options = (root.installOptions?.()?.options || []).filter(o => o.available);
const paths = [...new Set([saved.choiceId, options.find(o => o.kind === "portable")?.id].filter(Boolean))];
const states = { signedIn: { ok: true, signedIn: true, email: "person@example.invalid", name: "Test Person", logins: [{}] }, signedOut: { ok: true, signedIn: false, logins: [] } };
const SUMMARY = { files: { folders: [{ name: "Documents", bytes: 2e9 }, { name: "Pictures", bytes: 1e9 }], totalBytes: 3e9, limitBytes: 8 * 1024 ** 3, fits: true },
  settings: { groups: 3 }, wifi: { networks: 2, names: ["Home-5G", "Office Guest"] }, apps: ["Notes"], liveSpace: null };
const PLAN = { id: "fit-check", target: { size: 256e9 }, recoveryKey: { revealId: "fit-check" },
  changes: [{ action: "create", type: "root", sizeBytes: 21e9 }, { action: "create", type: "var", sizeBytes: 60e9 }] };
const results = [];
try {
  for (const width of [null, 760]) {
    if (width && !(await resize(width, original.height))) { results.push({ width, skipped: "the window could not be resized" }); continue; }
    for (const choiceId of paths) {
      for (const [state, account] of Object.entries(states)) {
        Object.assign(root, { account, choiceId, view: "who", plan: null });
        root.render();
        await wait(250);
        results.push({ screen: "who", choiceId, state, ...measure() });
        Object.assign(root, { view: "review", plan: { ...(saved.plan || {}), ...PLAN }, carrySummary: SUMMARY, carry: { files: true, settings: true }, carryOpen: false, keepSignedIn: true });
        root.render();
        await wait(250);
        results.push({ screen: "review", choiceId, state, ...measure() });
        root.carryOpen = true;
        root.render();
        await wait(400);
        results.push({ screen: "review, Comes with you open", choiceId, state, ...measure({ open: true }) });
      }
    }
  }
} finally {
  if (window.innerWidth !== original.width) await resize(original.width, original.height);
  Object.assign(root, saved);
  root.render();
}
return { ok: results.every(r => r.skipped || r.fits), results };
