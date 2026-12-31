import { Logger } from "@appmage/app-sdk";
import { keepInside } from "./composerMenu.js";

const tr = (key, values) => globalThis.translationManager?.t(key, values) ?? key.replace(/\{(\w+)\}/gu, (_, name) => values?.[name] ?? "");
/** The folders every account has. Their names are translated; a person's own folders keep the name they gave. */
export const STANDARD_ROLES = new Set(["inbox", "sent", "drafts", "archive", "trash", "spam"]);
export const isOwnFolder = (folder) => Boolean(folder) && !STANDARD_ROLES.has(folder.role);
export const folderLabel = (folder) => isOwnFolder(folder) ? folder.name : tr(folder.name);

/** What a person does with folders (docs/usage.md M9-M12): make, remove, empty, move to, report as spam. */
export class MailFolders {
  get log() { return this._log || (this._log = new Logger(this.constructor.name)); }
  /** @param dialogs { prompt, confirm, alert } as the window shows them */
  constructor(store, dialogs = {}) { this.store = store; this.dialogs = dialogs; }

  _find(folderId) {
    for (const account of this.store.getState().accounts) {
      const folder = (account.folders || []).find((f) => f.id === folderId && isOwnFolder(f));
      if (folder) return { account, folder };
    }
    return null;
  }

  _said(error, title) {
    this.log.warn("A folder was not changed", { code: error?.code, error: error?.message });
    return this.dialogs.alert?.(tr(/^MAIL_/u.test(error?.code || "") ? error.message : "That did not work. Try again."), { title: tr(title) });
  }

  /** M10. Asks for the name; returns the new folder, or null when the person left it or it was refused (then it was said). */
  async create(accountId) {
    const account = this.store.getState().accounts.find((a) => a.accountId === accountId);
    const name = String(await this.dialogs.prompt?.(tr("Name of the new folder in {account}:", { account: account?.accountLabel || account?.email || "" }), { title: tr("New Folder"), labels: { primary: tr("Create"), secondary: tr("Cancel") } }) || "").trim();
    if (!name) return null;
    try { return await this.store.createFolder(accountId, name); } catch (error) { await this._said(error, "The folder was not created"); return null; }
  }

  async remove(folderId) {
    const found = this._find(folderId);
    if (!found) return false;
    const question = found.folder.role === "label" ? "Remove the label {name}? Its mails stay in Gmail." : "Remove the folder {name}? It is removed on the mail server too.";
    if (!(await this.dialogs.confirm?.(tr(question, { name: found.folder.name }), { title: tr("Remove folder"), confirmLabel: tr("Remove") }))) return false;
    try { await this.store.deleteFolder(folderId); return true; } catch (error) { await this._said(error, "The folder was not removed"); return false; }
  }

  /** M12. `which` is trash or spam, of the account the list shows. */
  async empty(which) {
    const { activeAccountId, accounts, emptiable } = this.store.getState(), all = !activeAccountId || activeAccountId === "all";
    const shown = [...accounts.filter((a) => all || a.accountId === activeAccountId), ...(all ? [{ emptiable }] : [])].map((a) => a.emptiable?.[which] || {});
    const sum = (name) => shown.reduce((n, held) => n + (held[name] || 0), 0), count = sum("total"), onlyHere = sum("onlyHere");
    const [title, question] = which === "spam" ? ["Empty Spam", "Delete all mails in Spam for good? There are {count} on this computer; older ones on the mail server are deleted too. This can't be undone."]
      : ["Empty Trash", "Delete all mails in Trash for good? There are {count} on this computer; older ones on the mail server are deleted too. This can't be undone."];
    if (!(await this.dialogs.confirm?.([tr(question, { count }), onlyHere ? tr("Only on this computer, not on any mail server: {count}.", { count: onlyHere }) : ""].filter(Boolean).join("\n\n"), { title: tr(title), confirmLabel: tr("Delete for good") }))) return null;
    return this.store.emptyFolder(which);
  }

  /** M9. Where these rows can go. Rows of different accounts share only the folders every account has. */
  targets(rows) {
    const { accounts, activeFolder } = this.store.getState();
    const ids = new Set(rows.map((r) => r.accountId));
    const own = ids.size === 1 ? (accounts.find((a) => ids.has(a.accountId))?.folders || []).filter(isOwnFolder) : [];
    return [{ id: "inbox", name: tr("Inbox") }, { id: "archive", name: tr("Archive") }, { id: "spam", name: tr("Spam") }, { id: "trash", name: tr("Trash") },
      ...own.map((f) => ({ id: f.id, name: f.name, own: true }))].filter((t) => t.id !== activeFolder && !(t.id === "inbox" && activeFolder === "all-inboxes"));
  }
}

/** The menu of a Move button: it opens under it, closes by a choice, Escape or a click elsewhere. */
export function bindMoveMenu(button, menu, { targets, move, esc }) {
  if (!button || !menu) return;
  const close = () => { menu.style.display = "none"; button.setAttribute("aria-expanded", "false"); document.removeEventListener("click", close); };
  button.setAttribute("aria-haspopup", "menu"); button.setAttribute("aria-expanded", "false");
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    if (menu.style.display !== "none") return close();
    const list = targets(), firstOwn = list.findIndex((t) => t.own);
    menu.innerHTML = `<div class="menu-header">${esc(tr("Move to..."))}</div>${list.map((t, i) => `${i === firstOwn ? `<div class="menu-divider"></div>` : ""}<button class="menu-item" role="menuitem" data-move-dest="${esc(t.id)}" data-i18n-skip>${esc(t.name)}</button>`).join("")}`;
    menu.style.display = "flex"; keepInside(menu); button.setAttribute("aria-expanded", "true");
    document.addEventListener("click", close);
    menu.querySelector(".menu-item")?.focus();
    return undefined;
  });
  menu.addEventListener("click", (event) => {
    event.stopPropagation();
    const to = event.target?.closest?.("[data-move-dest]")?.getAttribute("data-move-dest");
    if (to) { close(); move(to); }
  });
  menu.addEventListener("keydown", (event) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); button.focus(); return; }
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!step) return;
    event.preventDefault(); event.stopPropagation();
    const items = [...menu.querySelectorAll(".menu-item")], at = items.indexOf(document.activeElement);
    items[(at + step + items.length) % items.length]?.focus();
  });
}
