// cloud-try-compute-pool.md §14.4: a machine with a lease always shows the time left in the panel;
// clicking opens what is off and that it is wiped; a 5-minute warning opens it once; a refused action
// opens it with the refusal's own words. Generic: any profile with a lease.
import test from "node:test";
import assert from "node:assert/strict";
import { OS_PRESETS } from "@appmage/app-sdk/presets";
import { withSystemApplets } from "../src/client/components/panel/OsDesktopPanel.js";
import { remainingText, leaseRemaining, warningDue, panelMessage, WARNING_MS } from "../src/client/components/applets/leaseModel.js";

const ENDS = Date.parse("2026-12-13T12:30:00Z");
const lease = { label: "Trial", endsAt: new Date(ENDS).toISOString(), wipedAtEnd: true };
const OFF = [
  { feature: "mailSend", words: "Sending mail is turned off on this computer." },
  { feature: "voip", words: "Calls are turned off on this computer." },
  { feature: "chatLinking", words: "Linking chat accounts such as WhatsApp is turned off on this computer." },
  { feature: "sync", words: "Sync is turned off on this computer." },
  { feature: "subsystems", words: "Android and Windows apps are turned off on this computer." },
  { feature: "installer", words: "Installing AppMageOS is turned off on this computer." },
];

test("every style's status panel carries the lease indicator (it hides itself without a lease)", () => {
  let checked = 0;
  for (const [style, preset] of Object.entries(OS_PRESETS)) {
    const panels = Object.values(preset?.panels || preset?.panel?.panels || {}).map((p) => p.layout).filter(Boolean);
    const layouts = panels.length ? panels : [preset?.panel?.layout || preset?.layout].filter(Boolean);
    for (const raw of layouts) {
      const layout = { left: raw.left || [], center: raw.center || [], right: raw.right || [] };
      const all = [...layout.left, ...layout.center, ...layout.right];
      if (!all.some((id) => ["tray", "quicksettings", "clock"].includes(id))) continue;
      const result = withSystemApplets(layout);
      assert.equal([...result.left, ...result.center, ...result.right].filter((id) => id === "leaseindicator").length, 1, style);
      checked++;
    }
  }
  assert.ok(checked >= 3);
});

test("time left: mm:ss, h:mm:ss from an hour, never negative; no lease, no indicator", () => {
  assert.equal(remainingText(29 * 60_000 + 5_000), "29:05");
  assert.equal(remainingText(3_600_000 + 61_000), "1:01:01");
  assert.equal(remainingText(-5), "00:00");
  assert.equal(leaseRemaining(lease, ENDS - 90_000), 90_000);
  assert.equal(leaseRemaining(null), null);
  assert.equal(leaseRemaining({ endsAt: "soon" }), null);
});

test("the 5-minute warning is due once, inside the last 5 minutes only", () => {
  assert.equal(warningDue(lease, ENDS - WARNING_MS - 1000, false), false);
  assert.equal(warningDue(lease, ENDS - WARNING_MS + 1000, false), true);
  assert.equal(warningDue(lease, ENDS - 60_000, true), false, "once");
  assert.equal(warningDue(lease, ENDS + 1000, false), false, "not after the end");
});

test("the panel lists what is off with each switch's plain words, and that the machine is wiped", () => {
  const seen = [];
  const t = (k) => { seen.push(k); return k; };
  const text = panelMessage({ lease, off: OFF, t });
  for (const o of OFF) assert.ok(text.includes(`• ${o.words}`), o.feature);
  assert.match(text, /wiped when the time is up/);
  assert.ok(seen.includes("Turned off on this computer:"), "through translation");
  const warn = panelMessage({ lease, off: OFF, t, warning: true });
  assert.match(warn.split("\n")[0], /^5 minutes left/);
  const refused = panelMessage({ lease, off: OFF, t, refused: "Sending mail is turned off on this computer." });
  assert.equal(refused.split("\n")[0], "Sending mail is turned off on this computer.", "the refusal's own words first");
});

globalThis.window ??= globalThis;

function fakeEl() {
  const classes = new Set();
  return {
    classList: { toggle: (c, on) => { if (on === undefined ? !classes.has(c) : on) classes.add(c); else classes.delete(c); }, contains: (c) => classes.has(c) },
    setAttribute(k, v) { this[k] = v; }, textContent: "", title: "",
  };
}

async function applet() {
  const { LeaseIndicatorApplet } = await import("../src/client/components/applets/LeaseIndicatorApplet.js");
  const a = new LeaseIndicatorApplet({ panel: {}, appClient: {} });
  a.element = fakeEl(); a.labelEl = fakeEl(); a.timeEl = fakeEl();
  a.element.classList.toggle("hidden", true);
  a.t = (k, vars) => (vars ? String(k).replace(/\{(\w+)\}/g, (_, n) => vars[n]) : k);
  const dialogs = [];
  a.alertDialog = async (message, options) => { dialogs.push({ message, title: options.title }); };
  return { a, dialogs };
}

test("the applet: hidden without a lease; label and time left with one; click opens the panel", async () => {
  const { a, dialogs } = await applet();
  a.apply({ lease: null, off: [] });
  assert.equal(a.element.classList.contains("hidden"), true);
  a.apply({ lease: { ...lease, endsAt: new Date(Date.now() + 20 * 60_000).toISOString() }, off: OFF });
  try {
    assert.equal(a.element.classList.contains("hidden"), false);
    assert.equal(a.labelEl.textContent, "Trial");
    assert.match(a.timeEl.textContent, /^(19:5\d|20:00)$/);
    await a.showPanel();
    assert.equal(dialogs.length, 1);
    assert.equal(dialogs[0].title, "Trial");
    assert.ok(dialogs[0].message.includes("• Sending mail is turned off on this computer."));
  } finally { a._stop(); }
});

test("the applet: the warning opens the panel once; a refusal opens it with its words, not twice in a row", async () => {
  const { a, dialogs } = await applet();
  a.apply({ lease: { ...lease, endsAt: new Date(Date.now() + 4 * 60_000).toISOString() }, off: OFF });
  try {
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(dialogs.length, 1, "warning shown on the first paint inside 5 minutes");
    assert.match(dialogs[0].message, /^5 minutes left/);
    assert.equal(a.element.classList.contains("warning"), true);
    a.paint();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(dialogs.length, 1, "once");
    a.onRefused({ feature: "mailSend", words: "Sending mail is turned off on this computer." });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(dialogs.length, 2);
    assert.match(dialogs[1].message, /^Sending mail is turned off on this computer\./);
    a.onRefused({ feature: "voip", words: "Calls are turned off on this computer." });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(dialogs.length, 2, "repeated refusals within 20 s do not stack dialogs");
  } finally { a._stop(); }
});

test("the applet reads the machine's limits from MachinePolicyRpc and listens for refusals", async () => {
  const src = await (await import("node:fs/promises")).readFile(new URL("../src/client/components/applets/LeaseIndicatorApplet.js", import.meta.url), "utf8");
  assert.match(src, /MachinePolicyRpc\.getRestrictions/);
  assert.match(src, /"machine-policy-refused"/);
});

// Review 2026-12-13 (UI): the warning is visible, the label is spaced, and Arabic (RTL) reads right,
// in every panel style. A static check of the stylesheet and of the applet painted at 05:00.
test("at 05:00 the indicator is in its warning style; the stylesheet styles it for every panel and RTL", async () => {
  const { LeaseIndicatorApplet } = await import("../src/client/components/applets/LeaseIndicatorApplet.js");
  const css = LeaseIndicatorApplet.styles;
  const rule = (sel) => {
    const at = css.indexOf(`${sel} {`);
    assert.ok(at >= 0, `rule ${sel}`);
    return css.slice(at, css.indexOf("}", at));
  };
  // The warning is visible: its own colour, background and border.
  const warn = rule(".os-panel-lease.warning");
  for (const p of ["color:", "background:", "border-color:"]) assert.ok(warn.includes(p), `warning sets ${p}`);
  assert.match(warn, /--os-warning/);
  assert.match(css, /prefers-reduced-motion/);
  // Spacing between icon, label and time; the label never pushes the time out.
  assert.match(rule(".os-panel-lease"), /gap:\s*6px/);
  assert.match(rule(".os-panel-lease-label"), /text-overflow:\s*ellipsis/);
  // RTL: logical properties only, and the time is an isolated LTR run with steady digits.
  assert.doesNotMatch(css, /(margin|padding)-(left|right)\s*:|\b(left|right)\s*:/u);
  const time = rule(".os-panel-lease-time");
  assert.match(time, /direction:\s*ltr/);
  assert.match(time, /unicode-bidi:\s*isolate/);
  assert.match(time, /tabular-nums/);
  // Horizontal bar and floating panels share the base rule (no style-specific hiding); a vertical
  // panel (left or right) stacks icon over time and drops the label.
  assert.doesNotMatch(css, /data-visual-style/);
  assert.match(rule('.os-panel[data-orientation="vertical"] .os-panel-lease'), /flex-direction:\s*column/);
  assert.match(css, /\.os-panel\[data-orientation="vertical"\] \.os-panel-lease-label \{ display: none; \}/);

  // Painted at exactly 05:00 left, in Arabic: the warning class, the label and an unmirrored time.
  const { a } = await applet();
  a.t = (k) => (k === "Trial" ? "تجربة" : k);
  const now = Date.now();
  a.apply({ lease: { ...lease, endsAt: new Date(now + 5 * 60_000).toISOString() }, off: OFF });
  try {
    a.paint(now);
    assert.equal(a.timeEl.textContent, "05:00");
    assert.equal(a.labelEl.textContent, "تجربة");
    assert.equal(a.element.classList.contains("warning"), true);
  } finally { a._stop(); }
});
