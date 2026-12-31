// The one screen a recovery key is ever shown on: this computer's recovery key (the installer's
// Review, Settings › Security: Show recovery key / Make a new recovery key;
// disk-encryption-and-home-storage.md §5.8) and a backup plan's recovery passphrase. The person
// saves or prints it (this computer's key: no Copy) and, for a new key, confirms "I've stored it".
//
// The key never leaves this module except to the person: it lives in a closure and in a *closed*
// shadow root, so document.body.innerText/textContent, UI Controller snapshots and `text` steps,
// and a component's own fields never hold it. It is never logged, never sent to the Assistant or
// telemetry, and copying marks it a secret (ClipboardRpc.write secret:true -> wl-copy --sensitive,
// which clipboard history never stores and clears after 30 s).

import { watchEditMenu } from "../core/EditMenu.js";
import { escapeHtml } from "../core/Security.js";
import { qrSvg } from "./qr-code.js";

const STYLE = `
  :host{all:initial}
  .backdrop{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;
    background:color-mix(in srgb,var(--os-scrim-color, #000) 55%,transparent);font-family:var(--os-font-family,system-ui,sans-serif);
    color:var(--os-text-primary,#f4f4f5);animation:fade var(--os-motion-duration-fast, .16s) ease-out}
  .dialog{box-sizing:border-box;inline-size:min(640px,calc(100vw - 32px));max-block-size:calc(100vh - 32px);overflow:auto;
    padding:24px;border-radius:var(--os-radius-lg,14px);background:var(--os-surface-1,#1d1f24);
    border:1px solid var(--os-border-color,rgba(255,255,255,.12));box-shadow:var(--os-shadow-xl, 0 24px 64px rgba(0,0,0,.45));
    display:flex;flex-direction:column;gap:14px;animation:rise var(--os-motion-duration-base, .18s) ease-out}
  h2{margin:0;font-size:var(--os-text-lg,19px);font-weight:700}
  p{margin:0;line-height:1.55;font-size:var(--os-text-sm,14px);color:var(--os-text-secondary,#c4c4cc)}
  .key{display:grid;grid-template-columns:repeat(4,max-content);justify-content:center;gap:8px 14px;padding:16px;
    border-radius:var(--os-radius-md,10px);background:var(--os-surface-2,#272a31);border:1px dashed var(--os-border-color,rgba(255,255,255,.2));
    font-family:var(--os-font-mono,ui-monospace,monospace);font-size:clamp(14px,2.4vw,18px);letter-spacing:.06em;user-select:all;direction:ltr}
  .meta{font-size:var(--os-text-xs,12px);color:var(--os-text-secondary,#c4c4cc);word-break:break-all;direction:ltr;text-align:start}
  .actions{display:flex;flex-wrap:wrap;gap:8px}
  button{font:inherit;font-size:var(--os-text-sm,14px);padding:8px 14px;border-radius:var(--os-radius-sm,8px);cursor:pointer;
    border:1px solid var(--os-border-color,rgba(255,255,255,.18));background:var(--os-surface-3,#30343c);color:inherit;
    transition:background var(--os-motion-duration-fast, .12s),transform var(--os-motion-duration-fast, .08s),box-shadow var(--os-motion-duration-fast, .12s)}
  button:hover{background:var(--os-surface-4,#3a3f48)}
  button:active{transform:scale(.97)}
  button:focus-visible,input:focus-visible{outline:2px solid var(--os-accent,#5b9dff);outline-offset:2px}
  button.primary{background:var(--os-accent,#3d7eff);border-color:transparent;color:var(--os-on-color, #fff)}
  button.primary:hover{filter:brightness(1.08)}
  button:disabled{opacity:.5;cursor:not-allowed;transform:none}
  label.ack{display:flex;gap:10px;align-items:flex-start;font-size:var(--os-text-sm,14px);line-height:1.45;cursor:pointer}
  label.ack input{margin-block-start:3px;inline-size:18px;block-size:18px}
  .status{min-block-size:1.2em;font-size:var(--os-text-xs,12px);color:var(--os-success,#5ad18a)}
  .footer{display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap}
  .warn{padding:10px 12px;border-radius:var(--os-radius-sm,8px);background:color-mix(in srgb,var(--os-warning,#e0a526) 16%,transparent);
    color:var(--os-text-primary,#f4f4f5);font-size:var(--os-text-sm,14px);line-height:1.45}
  .qr{display:flex;gap:14px;align-items:center;padding:12px;border-radius:var(--os-radius-md,10px);background:var(--os-surface-2,#272a31)}
  .qr svg{inline-size:132px;block-size:132px;flex:none;border-radius:var(--os-radius-sm, 6px)}
  .qr p{font-size:var(--os-text-xs,12px)}
  .drives{display:flex;flex-direction:column;gap:8px;padding:12px;border-radius:var(--os-radius-md,10px);background:var(--os-surface-2,#272a31)}
  .drives p{font-size:var(--os-text-xs,12px)}
  .drives .list{display:flex;flex-wrap:wrap;gap:8px}
  iframe{position:fixed;inline-size:0;block-size:0;border:0;visibility:hidden}
  @keyframes fade{from{opacity:0}}
  @keyframes rise{from{transform:translateY(10px);opacity:.6}}
  @media (prefers-reduced-motion:reduce){.backdrop,.dialog{animation:none}button{transition:none}}
`;


/** The key in groups of eight, as it is typed (the dashed modhex form). */
export function keyGroups(key) {
  return String(key || "").split("-").filter(Boolean);
}

/** The text of a saved or printed recovery kit: what it unlocks, where, and the key. */
export function recoveryKitText({ key, heading, lines = [] }) {
  return [heading, "", ...lines, "", key, ""].join("\n");
}

/** What is typed here stays here: the page can't see that a field inside has the keyboard, so its own keys, like "type
 * anywhere to search", would take it. Escape and Tab are the window's own, handled before on the document. */
function keepKeys(root) {
  for (const type of ["keydown", "keypress", "keyup"]) root.addEventListener(type, (event) => event.stopPropagation());
}

/**
 * Show KEY once. Resolves "stored" after the person confirms they stored it, or "cancelled" when
 * cancelling is allowed (a change that waits for the key to be saved) and they cancel.
 * confirm: false (the key already works and can be seen again: the installer's Review, Settings ›
 * Security › Show recovery key) leaves out "I've stored it": Done (doneLabel, e.g. "Hide") and
 * Escape just close it and resolve "closed".
 * copy: false (this computer's recovery key: never on the clipboard at all) leaves out
 * Copy; Save to a file and Print stay.
 *
 * options: { key, t, rpc?, title, intro, warning?, kitHeading, kitLines?, fileName, allowCancel?,
 *            cancelLabel?, doneLabel?, qr?, inMemory? }
 * Qr shows the key as a QR code to scan with a phone (drawn here, never sent anywhere).
 * inMemory (a live session, whose files are in memory and gone after a restart) leaves out
 * "Save to a file", which would only save it on this computer's memory.
 * drives: { list() -> [{ device, name }], save(device) -> { ok, drive, fileName, released } | { error } }
 * offers "Save to a USB drive" (the installer: its daemon writes the key it holds, so the key is
 * never passed back through here); `error` is an already translated sentence.
 */
export function openRecoveryKeyReveal(options) {
  const { key, t = (s) => s, rpc = null, allowCancel = false, confirm = true, copy = true } = options || {};
  if (!keyGroups(key).length) return Promise.reject(new Error("No recovery key to show."));
  const host = document.createElement("div");
  host.setAttribute("data-i18n-skip", "");
  // A person's own answer: the Assistant's UI automation may never press it (os-ui-controller.md).
  host.setAttribute("data-human-only", "");
  host.setAttribute("data-recovery-key-reveal", "");
  const root = host.attachShadow({ mode: "closed" });
  keepKeys(root);
  const previousFocus = document.activeElement;
  const kit = recoveryKitText({ key, heading: options.kitHeading || options.title, lines: options.kitLines || [] });
  const groups = keyGroups(key);

  root.innerHTML = `<style>${STYLE}</style>
    <div class="backdrop">
      <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="rk-title" aria-describedby="rk-intro">
        <h2 id="rk-title">${/* label-ok: our own headings */ escapeHtml(options.title || t("Your recovery key"))}</h2>
        <p id="rk-intro">${escapeHtml(options.intro || "")}</p>
        ${options.warning ? `<div class="warn" role="note">${escapeHtml(options.warning)}</div>` : ""}
        <div class="key" role="group" aria-label="${escapeHtml(t("Recovery key, {n} groups of eight characters", { n: groups.length }))}">
          ${groups.map((g, i) => `<span aria-label="${escapeHtml(t("Group {n}: {chars}", { n: i + 1, chars: g.split("").join(" ") }))}">${escapeHtml(g)}</span>`).join("")}
        </div>
        ${options.qr ? `<div class="qr" data-testid="recovery-key-qr">${qrSvg(key, { label: t("Recovery key as a QR code") })}<p>${escapeHtml(t("Scan it with your phone's camera and save it in a password manager or notes app."))}</p></div>` : ""}
        ${(options.kitLines || []).length ? `<div class="meta">${options.kitLines.map(escapeHtml).join("<br>")}</div>` : ""}
        <div class="actions">
          ${copy ? `<button type="button" data-act="copy">${escapeHtml(t("Copy"))}</button>` : ""}
          ${options.inMemory ? "" : `<button type="button" data-act="save">${escapeHtml(t("Save to a file"))}</button>`}
          ${options.drives ? `<button type="button" data-act="drives">${escapeHtml(t("Save to a USB drive"))}</button>` : ""}
          <button type="button" data-act="print">${escapeHtml(t("Print"))}</button>
        </div>
        ${options.drives ? `<div class="drives" data-testid="recovery-key-drives" hidden></div>` : ""}
        <div class="status" role="status" aria-live="polite"></div>
        ${confirm ? `<label class="ack"><input type="checkbox" data-act="ack">
          <span>${escapeHtml(t("I've stored this recovery key somewhere safe, away from this computer."))}</span></label>` : ""}
        <div class="footer">
          ${allowCancel && confirm ? `<button type="button" data-act="cancel">${escapeHtml(options.cancelLabel || t("Cancel"))}</button>` : ""}
          <button type="button" class="primary" data-act="done" ${confirm ? "disabled" : ""}>${escapeHtml(options.doneLabel || t("Done"))}</button>
        </div>
      </div>
    </div>`;
  // While it is shown, the Assistant takes no picture of the screen (KeyringService.reportSecretOnScreen).
  const reportShown = (open) => { rpc?.("KeyringRpc.reportSecretOnScreen", { open, source: "recovery-key" })?.catch?.(() => {}); };
  const reporting = setInterval(() => reportShown(true), 20_000);
  reportShown(true);
  document.body.appendChild(host);

  const $ = (sel) => root.querySelector(sel);
  const status = $(".status");
  const say = (text) => { status.textContent = text; };

  return new Promise((resolve) => {
    let finished = false;
    const finish = (result) => {
      if (finished) return;
      finished = true;
      clearInterval(reporting);
      reportShown(false);
      document.removeEventListener("keydown", onKey, true);
      root.innerHTML = "";
      host.remove();
      try { previousFocus?.focus?.(); } catch { /* the opener is gone */ }
      resolve(result);
    };
    const focusables = () => [...root.querySelectorAll("button:not([disabled]),input")];
    const onKey = (event) => {
      if (event.key === "Escape" && !confirm) { event.preventDefault(); finish("closed"); return; }
      if (event.key === "Escape" && allowCancel) { event.preventDefault(); finish("cancelled"); return; }
      if (event.key !== "Tab" && event.code !== "Tab") return; // with Shift the key is "Unidentified"
      const items = focusables();
      if (!items.length) return;
      const index = items.indexOf(root.activeElement);
      event.preventDefault();
      items[(index + (event.shiftKey ? -1 : 1) + items.length) % items.length].focus();
    };
    document.addEventListener("keydown", onKey, true);

    $('[data-act="copy"]')?.addEventListener("click", async () => {
      try {
        if (rpc) await rpc("ClipboardRpc.write", { text: key, secret: true });
        else await navigator.clipboard.writeText(key);
        say(t("Copied. Paste it into your password manager now; the clipboard clears itself."));
      } catch {
        try { await navigator.clipboard.writeText(key); say(t("Copied.")); } catch { say(t("Copying is not available here; save or print it instead.")); }
      }
    });
    $('[data-act="save"]')?.addEventListener("click", () => {
      const url = URL.createObjectURL(new Blob([kit], { type: "text/plain" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = options.fileName || "recovery-key.txt";
      root.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      say(t("Saved to your Downloads folder. Move it off this computer (a USB stick or another device)."));
    });
    // The USB drives offered by the caller; choosing one saves the key there.
    const drivesPanel = $(".drives");
    const showDrives = async () => {
      drivesPanel.hidden = false;
      drivesPanel.innerHTML = `<p>${escapeHtml(t("Looking for USB drives…"))}</p>`;
      let drives = [];
      try { drives = await options.drives.list(); } catch { drives = null; }
      if (finished) return;
      const refresh = `<button type="button" data-act="drives-refresh">${escapeHtml(t("Refresh"))}</button>`;
      drivesPanel.innerHTML = !drives
        ? `<p>${escapeHtml(t("The list of USB drives could not be read. Select Refresh to try again."))}</p><div class="list">${refresh}</div>`
        : drives.length
          ? `<p>${escapeHtml(t("Choose the USB drive to save the key to. Use a drive you keep away from this computer."))}</p>
             <div class="list">${drives.map((d, i) => `<button type="button" data-drive="${i}" data-i18n-skip>${escapeHtml(d.name)}</button>`).join("")}${refresh}</div>`
          : `<p>${escapeHtml(t("Plug in a USB drive, then select Refresh. The USB stick AppMageOS is running from can't be used."))}</p><div class="list">${refresh}</div>`;
      drivesPanel.querySelector('[data-act="drives-refresh"]')?.addEventListener("click", showDrives);
      drivesPanel.querySelectorAll("[data-drive]").forEach((button) => button.addEventListener("click", async () => {
        const drive = drives[Number(button.dataset.drive)];
        drivesPanel.querySelectorAll("button").forEach((b) => { b.disabled = true; });
        say(t("Saving to {drive}…", { drive: drive.name }));
        let result;
        try { result = await options.drives.save(drive.device); } catch { result = null; }
        if (finished) return;
        drivesPanel.querySelectorAll("button").forEach((b) => { b.disabled = false; });
        if (result?.ok) {
          say(result.released === false
            ? t("Saved to {drive} as {file}. Wait a few seconds before you unplug it, and keep it away from this computer.", { drive: result.drive || drive.name, file: result.fileName })
            : t("Saved to {drive} as {file}. Keep the drive away from this computer.", { drive: result.drive || drive.name, file: result.fileName }));
        } else {
          say(result?.error || t("The key could not be saved to that drive. Try another drive, or copy or print it."));
        }
      }));
    };
    $('[data-act="drives"]')?.addEventListener("click", showDrives);
    $('[data-act="print"]').addEventListener("click", () => {
      // A frame inside the closed shadow root: written, printed and removed.
      const frame = document.createElement("iframe");
      root.appendChild(frame);
      const doc = frame.contentDocument;
      doc.open();
      // label-ok: our own headings
      doc.write(`<!doctype html><meta charset="utf-8"><title>${escapeHtml(options.kitHeading || options.title || "")}</title>
        <pre style="font:16px/1.6 ui-monospace,monospace;white-space:pre-wrap">${escapeHtml(kit)}</pre>`);
      doc.close();
      frame.contentWindow.focus();
      frame.contentWindow.print();
      setTimeout(() => frame.remove(), 1000);
    });
    const ack = $('[data-act="ack"]');
    const done = $('[data-act="done"]');
    if (!confirm) done.addEventListener("click", () => finish("closed"));
    else {
      ack.addEventListener("change", () => { done.disabled = !ack.checked; });
      done.addEventListener("click", () => { if (ack.checked) finish("stored"); });
    }
    $('[data-act="cancel"]')?.addEventListener("click", () => finish("cancelled"));
    ($('[data-act="copy"]') || $('[data-act="done"]'))?.focus();
  });
}

/**
 * Ask for a recovery key (and other fields, e.g. a new password or a backup ID) in the same closed
 * shadow root, so what is typed never sits in the page's DOM or in a transient surface's payload.
 * Resolves the values by field name, or null when cancelled. options: { t, title, intro, submitLabel,
 * fields: [{ name, label, type: "text"|"password", help?, autocomplete?, validate?(value, values) -> error|null }] }
 */
export function openRecoveryKeyEntry(options) {
  const { t = (s) => s, fields = [] } = options || {};
  const host = document.createElement("div");
  host.setAttribute("data-i18n-skip", "");
  // A person's own answer: the Assistant's UI automation may never press it (os-ui-controller.md).
  host.setAttribute("data-human-only", "");
  host.setAttribute("data-recovery-key-entry", "");
  const root = host.attachShadow({ mode: "closed" });
  keepKeys(root);
  watchEditMenu(root);
  const previousFocus = document.activeElement;
  root.innerHTML = `<style>${STYLE}
      form{display:flex;flex-direction:column;gap:12px}
      .field{display:flex;flex-direction:column;gap:4px;font-size:var(--os-text-sm,14px)}
      .field input{font:inherit;padding:8px 10px;border-radius:var(--os-radius-sm,8px);border:1px solid var(--os-border-color,rgba(255,255,255,.18));
        background:var(--os-surface-2,#272a31);color:inherit}
      .field small{color:var(--os-text-secondary,#c4c4cc);font-size:var(--os-text-xs,12px)}
      .error{min-block-size:1.2em;color:var(--os-danger,#ff6b6b);font-size:var(--os-text-xs,12px)}</style>
    <div class="backdrop">
      <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="rk-title" aria-describedby="rk-intro">
        <h2 id="rk-title">${/* label-ok: our own headings */ escapeHtml(options.title || "")}</h2>
        <p id="rk-intro">${escapeHtml(options.intro || "")}</p>
        <form novalidate>
          ${fields.map((f, i) => `<label class="field"><span>${escapeHtml(f.label)}</span>
            <input name="${escapeHtml(f.name)}" type="${f.type === "password" ? "password" : "text"}" autocomplete="${escapeHtml(f.autocomplete || "off")}"
              spellcheck="false" ${i === 0 ? "autofocus" : ""} ${f.help ? `aria-describedby="help-${i}"` : ""}>
            ${f.help ? `<small id="help-${i}">${escapeHtml(f.help)}</small>` : ""}</label>`).join("")}
          <div class="error" role="alert"></div>
          <div class="footer">
            <button type="button" data-act="cancel">${escapeHtml(t("Cancel"))}</button>
            <button type="submit" class="primary">${escapeHtml(options.submitLabel || t("Continue"))}</button>
          </div>
        </form>
      </div>
    </div>`;
  document.body.appendChild(host);
  const form = root.querySelector("form");
  const error = root.querySelector(".error");
  return new Promise((resolve) => {
    let finished = false;
    const finish = (result) => {
      if (finished) return;
      finished = true;
      document.removeEventListener("keydown", onKey, true);
      root.innerHTML = "";
      host.remove();
      try { previousFocus?.focus?.(); } catch { /* the opener is gone */ }
      resolve(result);
    };
    const onKey = (event) => {
      if (event.key === "Escape") { event.preventDefault(); finish(null); return; }
      if (event.key !== "Tab" && event.code !== "Tab") return; // with Shift the key is "Unidentified"
      const items = [...root.querySelectorAll("input,button")];
      const index = items.indexOf(root.activeElement);
      event.preventDefault();
      items[(index + (event.shiftKey ? -1 : 1) + items.length) % items.length].focus();
    };
    document.addEventListener("keydown", onKey, true);
    root.querySelector('[data-act="cancel"]').addEventListener("click", () => finish(null));
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const values = Object.fromEntries(fields.map((f) => [f.name, root.querySelector(`input[name="${f.name}"]`).value]));
      for (const field of fields) {
        const problem = field.validate ? field.validate(values[field.name], values) : (values[field.name] ? null : t("This field is required."));
        if (problem) { error.textContent = problem; root.querySelector(`input[name="${field.name}"]`).focus(); return; }
      }
      if (options.onSubmit) {
        // The caller acts while the dialog stays open, so a refused key can be typed again.
        const submit = form.querySelector('button[type="submit"]');
        submit.disabled = true;
        try {
          const outcome = await options.onSubmit(values);
          if (outcome && outcome.error) { error.textContent = outcome.error; submit.disabled = false; return; }
        } catch (failure) {
          error.textContent = failure?.message || t("That did not work. Try again.");
          submit.disabled = false;
          return;
        }
        finish(true);
        return;
      }
      finish(values);
    });
    root.querySelector("input")?.focus();
  });
}

/** Shared check for a typed recovery key: 64 modhex letters in any case, dashes and spaces ignored. */
export function looksLikeRecoveryKey(value) {
  const compact = String(value || "").toLowerCase().replace(/[\s-]/g, "");
  return compact.length === 64 && /^[cbdefghijklnrtuv]+$/.test(compact);
}
