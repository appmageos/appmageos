import { bindComposerMenu } from "./composerMenu.js";

const tr = (key, values) => globalThis.translationManager?.t(key, values) ?? key;
const EMPTY_START = /^(?:\s*<p[^>]*>(?:\s|&nbsp;|<br[^>]*>)*<\/p>)+/u;

/** A body with a template's text at its start, in the place of the empty lines there; null when something is written there already. */
export function withTemplate(html, template) {
  const rest = html.replace(EMPTY_START, "");
  return rest !== html || !html.trim() || /^\s*(?:<p[^>]*>--(?:\s|&nbsp;)*<br|<hr\b)/u.test(html) ? template + rest : null;
}

/** What a template keeps of a mail: the text above a quoted mail. */
export const templateBody = (html) => { const quote = html.search(/<hr\b/u); return (quote < 0 ? html : html.slice(0, quote)).replace(EMPTY_START, ""); };

/** docs/usage.md W18: the composer's Templates menu. `insert(template)` puts one in; `current()` is the mail as { subject, bodyHtml }. */
export function bindTemplates(button, menu, { store, esc, insert, current, say, log }) {
  let templates = [];
  const failed = (error) => { log?.warn("A template was not changed", { code: error?.code, error: error?.message }); say(tr(/^MAIL_/u.test(error?.code || "") ? error.message : "That did not work. Try again.")); };
  const save = async () => {
    const mail = current();
    if (!mail.bodyHtml.replace(/<[^>]*>|&nbsp;|\s/gu, "")) return say(tr("Write the text first, then save it as a template."));
    const name = String(await store.prompt?.(tr("Name of the template:"), { title: tr("Save as Template"), labels: { primary: tr("Save"), secondary: tr("Cancel") } }) || "").trim();
    if (!name) return undefined;
    const same = templates.find((t) => t.name.toLowerCase() === name.toLowerCase());
    if (same && !(await store.confirm?.(tr("There is a template with the name {name}. Replace it?", { name: same.name }), { title: tr("Save as Template"), confirmLabel: tr("Replace") }))) return undefined;
    try { await store.rpc("MailRpc.saveTemplate", { ...(same ? { id: same.id } : {}), name, ...mail }); return say(tr("The template is saved.")); } catch (error) { return failed(error); }
  };
  const remove = async (template) => {
    if (!(await store.confirm?.(tr("Delete the template {name}?", { name: template.name }), { title: tr("Templates"), confirmLabel: tr("Delete") }))) return;
    try { await store.rpc("MailRpc.deleteTemplate", { id: template.id }); } catch (error) { failed(error); }
  };
  return bindComposerMenu(button, menu, {
    html: async () => {
      try { templates = (await store.rpc("MailRpc.getTemplates", {}))?.templates || []; } catch (error) { templates = []; failed(error); }
      return `<div class="menu-header">${esc(tr("Templates"))}</div>
        ${templates.map((t, i) => `<div class="menu-row"><button class="menu-item" role="menuitem" data-choose="use" data-index="${i}"><span dir="auto" data-i18n-skip>${esc(t.name)}</span></button>
          <button class="menu-remove" data-choose="delete" data-index="${i}" title="${esc(tr("Delete"))}" aria-label="${esc(tr("Delete the template {name}?", { name: t.name }))}">✕</button></div>`).join("") || `<p class="menu-note">${esc(tr("No templates yet."))}</p>`}
        <div class="menu-divider"></div>
        <button class="menu-item" role="menuitem" data-choose="save">${esc(tr("Save this mail as a template…"))}</button>`;
    },
    choose: (element) => {
      const what = element.getAttribute("data-choose"), template = templates[Number(element.getAttribute("data-index"))];
      if (what === "save") return save();
      return template && (what === "use" ? insert(template) : remove(template));
    }
  });
}
