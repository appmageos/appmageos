import { escapeHtml } from "@appmage/app-sdk";
import { openRecoveryKeyEntry } from "@appmage/app-sdk/recovery-key";
import { attempt } from "./helpers/panelProblems.js";
import { ACCOUNT_CHANGE, ACCOUNT_CREATE_OR_DELETE, accountFailureText, accountRefusalText } from "./helpers/accountRefusal.js";

// Shown as "GB" (as Grow home did); Root1 keeps whole GiB.
const GB = 1024 ** 3;

export default class UsersPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("UsersPanel") : (window.Logger ? new window.Logger("UsersPanel") : console));
  }

  static id = "users";
  // Does not apply everywhere (the availability resolver; Settings greys it with the reason).
  static requires = ["feature:users"];
  static label = "Users";
  static icon = "bi bi-people-fill";
  static position = 120;
  static adminOnly = true;
  static immediate = true;

  constructor() {
    this.users = [];
    this.activeUserForm = false;
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  /** Home folder limit (disk-encryption-and-home-storage.md §5.7): administrators only, off by
   * default, for subvolume homes. The limit is homed's diskSize, applied as a simple quota. */
  renderHomeLimit(shell, u) {
    if (u.storage !== "subvolume") return "";
    const name = u.realName || u.username;
    const mode = this.homeLimitsMode;
    const muted = "margin: 0; font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));";
    const limit = Number.isFinite(u.homeLimit) && u.homeLimit > 0 ? Math.round(u.homeLimit / GB) : null;
    const used = Number.isFinite(u.diskUsage) ? Math.round(u.diskUsage / GB) : null;
    const unavailable = mode === "qgroup";
    const status = limit === null
      ? shell.t("Off — {name} can use any free space on this computer.", { name })
      : shell.t("Limit to {n} GB", { n: limit }) + (used !== null ? ` · ${shell.t("Using {used} of {n} GB", { used, n: limit })}` : "");
    return `
          <div class="user-home-limit" data-limit="${limit ?? ""}" style="padding: 14px 16px; border-radius: var(--os-radius-sm); background: var(--os-surface-2, var(--bs-tertiary-bg)); border: 1px solid var(--os-border-color, var(--bs-border-color)); display: flex; flex-direction: column; gap: 8px;">
            <div style="font-size: var(--os-text-sm); font-weight: 700; color: var(--os-text-primary, var(--bs-heading-color));"><i class="bi bi-hdd-fill text-primary me-1"></i> ${shell.escapeHtml(shell.t("Home folder limit"))}</div>
            <p class="user-home-limit-status" style="${muted}">${shell.escapeHtml(status)}</p>
            ${unavailable ? `<p role="note" style="${muted}">${shell.escapeHtml(shell.t("Home folder limits aren't available on this computer."))}</p>` : ""}
            ${!unavailable && mode === "off" && limit === null ? `<p role="note" style="${muted}">${shell.escapeHtml(shell.t("Limits count files saved from now on"))}</p>` : ""}
            <div style="display: flex; justify-content: flex-end; gap: 8px;">
              ${limit !== null ? `<button class="settings-btn btn-home-limit-off" type="button" data-user="${shell.escapeHtml(u.username)}" ${unavailable ? "disabled" : ""} style="height: 34px; font-size: var(--os-text-xs);">${shell.escapeHtml(shell.t("Turn off"))}</button>` : ""}
              <button class="settings-btn btn-home-limit-set" type="button" data-user="${shell.escapeHtml(u.username)}" ${unavailable ? "disabled" : ""} style="height: 34px; font-size: var(--os-text-xs);">
                <i class="bi bi-sliders"></i> ${shell.escapeHtml(limit === null ? shell.t("Set a limit") : shell.t("Change limit"))}
              </button>
            </div>
          </div>`;
  }

  /** Ask for the limit in GB (the same entry dialog My Account's Grow home used), then set it. */
  async setHomeLimit(shell, container, username, clear) {
    const user = this.users.find((u) => u.username === username) || { username };
    const name = user.realName || username;
    let bytes = null;
    if (!clear) {
      const used = Number.isFinite(user.diskUsage) ? Math.ceil(user.diskUsage / GB) : 0;
      const values = await openRecoveryKeyEntry({ humanOnly: true,
        t: (k, r) => shell.t(k, r),
        title: shell.t("Home folder limit"),
        intro: shell.t("{name} gets a message when their home folder reaches the limit. Nothing is deleted.", { name }),
        submitLabel: shell.t("Save"),
        fields: [{ name: "gb", label: shell.t("Limit in GB"),
          validate: (v) => {
            const n = Number(v);
            if (!Number.isInteger(n) || n < 1) return shell.t("Choose a whole number of GB.");
            if (n < used) return shell.t("{name} already uses {used} GB.", { name, used });
            return null;
          } }],
      });
      if (!values) return;
      bytes = Number(values.gb) * GB;
    }
    try {
      await shell.ensureElevated();
      await shell.rpc("SystemRpc.setHomeLimit", { username, bytes }, ACCOUNT_CHANGE);
      shell.showStatus?.(shell.t("Home folder limit saved."), "success");
      await this.render(shell, container);
      await this.bindEvents(shell, container);
    } catch (err) {
      shell.showStatus?.(accountFailureText(shell, err, "The home folder limit could not be saved.", name), "error");
    }
  }

  /** Make administrator / standard. The last administrator stays one: nobody could change the system after that. */
  privilegeButton(shell, u) {
    if (["appmage", "root"].includes(u.username)) return "";
    const last = u.isAdmin && this.users.filter((other) => other.isAdmin).length <= 1;
    const label = shell.t(u.isAdmin ? "Make standard user" : "Make administrator");
    return `<button class="settings-btn btn-user-privilege" data-human-only data-user="${shell.escapeHtml(u.username)}" ${last ? `disabled title="${shell.escapeHtml(shell.t("This computer needs at least one administrator."))}"` : ""} style="height: 34px; font-size: var(--os-text-xs); margin-inline: auto 8px;">${shell.escapeHtml(label)}</button>`;
  }

  async changePrivilege(shell, container, username, button) {
    const user = this.users.find((u) => u.username === username);
    if (!user) return;
    const name = user.realName || username, isAdmin = !user.isAdmin;
    const sure = await shell.confirmDialog(shell.t(isAdmin ? "{name} will be able to change the whole system and every account on this computer." : "{name} will no longer be able to change the system or other accounts.", { name }),
      { title: shell.t(isAdmin ? "Make {name} an administrator?" : "Make {name} a standard user?", { name }), labels: { primary: shell.t(isAdmin ? "Make administrator" : "Make standard user"), secondary: shell.t("Cancel") } });
    if (!sure) return;
    const changed = await attempt(shell, (error) => accountRefusalText(shell, error) || shell.t("The account was not changed. Try again."), async () => {
      await shell.ensureElevated();
      return shell.rpc("SystemRpc.updateUserPrivileges", { username, isAdmin }, ACCOUNT_CHANGE);
    }, { button });
    if (!changed) return;
    await this.render(shell, container);
    await this.bindEvents(shell, container);
    shell.showStatus?.(shell.t("{name} has the new rights from the next sign-in.", { name }), "success");
  }

  renderUserCard(shell, u) {
    const uname = u.username || "user";
    const displayName = u.realName || uname;
    const initial = (displayName || uname || "U").charAt(0).toUpperCase();

    return `
      <div class="user-account-card" data-username="${shell.escapeHtml(uname)}" style="border: 1px solid var(--os-border-color, var(--bs-border-color)); border-radius: var(--os-radius-sm); background: var(--os-surface-2, var(--bs-tertiary-bg)); overflow: hidden; transition: border-color var(--os-motion-duration-base);">
        <div class="user-row-header" style="padding: 14px 18px; display: flex; align-items: center; justify-content: space-between; cursor: pointer; user-select: none;">
          <div style="display: flex; align-items: center; gap: 14px;">
            <div style="width: 40px; height: 40px; border-radius: 50%; background: var(--os-accent, var(--bs-primary)); color: var(--bs-primary-contrast, #fff); display: grid; place-items: center; font-weight: 700; font-size: var(--os-text-md); flex-shrink: 0; box-shadow: 0 2px 8px color-mix(in srgb, var(--os-shadow-color) 15%, transparent);" data-i18n-skip>
              ${escapeHtml(initial)}
            </div>
            <div>
              <div style="font-weight: 700; font-size: calc(var(--os-text-base) * 1.036); color: var(--os-text-primary, var(--bs-heading-color));" data-i18n-skip>${shell.escapeHtml(displayName)}</div>
              <div style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); display: flex; align-items: center; gap: 6px; margin-top: 2px;">
                <span data-i18n-skip>${shell.escapeHtml(uname)}</span>
                ${u.isAdmin ? `<span class="badge" style="background: var(--os-accent, var(--bs-primary)); color: var(--os-on-color); font-size: calc(var(--os-text-base) * 0.714); padding: 2px 6px; border-radius: var(--os-radius-xs); font-weight: 600;" data-i18n="Admin">${shell.t("Admin")}</span>` : `<span class="badge" style="background: var(--os-surface-3, var(--bs-secondary-bg)); color: var(--os-text-secondary, var(--bs-secondary-color)); font-size: calc(var(--os-text-base) * 0.714); padding: 2px 6px; border-radius: var(--os-radius-xs);" data-i18n="Standard">${shell.t("Standard")}</span>`}
              </div>
            </div>
          </div>
          <button class="win-btn btn-toggle-user" type="button" aria-label="${shell.t("Expand User Details")}" style="background: transparent; border: none; color: var(--os-text-secondary, var(--bs-secondary-color)); font-size: var(--os-text-md); width: 32px; height: 32px; border-radius: 50%; display: grid; place-items: center; cursor: pointer;">
            <i class="bi bi-chevron-down toggle-chevron" style="transition: transform var(--os-motion-duration-base) var(--os-motion-easing-standard); pointer-events: none;"></i>
          </button>
        </div>

        <div class="user-details-panel" style="display: none; padding: 18px 20px; border-top: 1px solid var(--os-border-color, var(--bs-border-color)); flex-direction: column; gap: 16px; background: var(--os-surface-1, var(--bs-secondary-bg));">
          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 14px;">
            <div>
              <label style="font-size: var(--os-text-xs); font-weight: 600; color: var(--os-text-secondary, var(--bs-secondary-color)); margin-bottom: 4px; display: block;" data-i18n="Real Name">${shell.t("Real Name")}</label>
              <input class="settings-input theme-input edit-realname" type="text" value="${shell.escapeHtml(displayName || '')}" style="width: 100%;">
            </div>
            <div>
              <label style="font-size: var(--os-text-xs); font-weight: 600; color: var(--os-text-secondary, var(--bs-secondary-color)); margin-bottom: 4px; display: block;" data-i18n="Login Shell">${shell.t("Login Shell")}</label>
              <select class="settings-select form-select edit-shell" style="width: 100%;">
                <option value="/bin/bash" data-i18n="/bin/bash" ${u.shell === '/bin/bash' ? 'selected' : ''}>/bin/bash</option>
                <option value="/bin/zsh" data-i18n="/bin/zsh" ${u.shell === '/bin/zsh' ? 'selected' : ''}>/bin/zsh</option>
                <option value="/bin/sh" data-i18n="/bin/sh" ${u.shell === '/bin/sh' ? 'selected' : ''}>/bin/sh</option>
              </select>
            </div>
          </div>

          ${this.renderHomeLimit(shell, u)}

          <!-- Reset Password Section -->
          <div style="padding: 14px 16px; border-radius: var(--os-radius-sm); background: var(--os-surface-2, var(--bs-tertiary-bg)); border: 1px solid var(--os-border-color, var(--bs-border-color)); display: flex; flex-direction: column; gap: 12px;">
            <div style="display: flex; align-items: center; justify-content: space-between;">
              <div style="font-size: var(--os-text-sm); font-weight: 700; color: var(--os-text-primary, var(--bs-heading-color));" data-i18n="Reset Password">
                <i class="bi bi-key-fill text-primary me-1"></i> ${shell.t("Reset Password")}
              </div>
              <div class="password-feedback-badge" style="display: none; font-size: calc(var(--os-text-base) * 0.821); font-weight: 600; padding: 3px 10px; border-radius: var(--os-radius-sm);"></div>
            </div>
            ${uname === this.ownUsername ? `<div>
              <label style="font-size: var(--os-text-2xs); font-weight: 600; color: var(--os-text-secondary, var(--bs-secondary-color)); margin-bottom: 4px; display: block;">${shell.t("Current Password *")}</label>
              <input class="settings-input theme-input edit-current-password" type="password" autocomplete="current-password" style="width: 100%;">
            </div>` : ""}
            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px;">
              <div>
                <label style="font-size: var(--os-text-2xs); font-weight: 600; color: var(--os-text-secondary, var(--bs-secondary-color)); margin-bottom: 4px; display: block;" data-i18n="New Password">${shell.t("New Password")}</label>
                <input class="settings-input theme-input edit-new-password" type="password" data-i18n-placeholder="Enter new password" placeholder="${shell.t("Enter new password")}" style="width: 100%;">
              </div>
              <div>
                <label style="font-size: var(--os-text-2xs); font-weight: 600; color: var(--os-text-secondary, var(--bs-secondary-color)); margin-bottom: 4px; display: block;" data-i18n="Confirm Password">${shell.t("Confirm Password")}</label>
                <input class="settings-input theme-input edit-confirm-password" type="password" data-i18n-placeholder="Confirm new password" placeholder="${shell.t("Confirm new password")}" style="width: 100%;">
              </div>
            </div>
            <div style="display: flex; align-items: center; justify-content: space-between; margin-top: 2px;">
              <div class="password-feedback-text" style="font-size: var(--os-text-xs); font-weight: 500; color: var(--os-text-secondary, var(--bs-secondary-color));"></div>
              <button class="settings-btn settings-btn-primary btn-change-password" data-user="${shell.escapeHtml(uname)}" data-i18n="Update Password" style="height: 34px; font-size: calc(var(--os-text-base) * 0.893); padding: 0 16px; display: inline-flex; align-items: center; gap: 6px;">
                <i class="bi bi-key-fill"></i> <span>${shell.t("Update Password")}</span>
              </button>
            </div>
          </div>

          <!-- Actions Footer -->
          <div style="display: flex; justify-content: space-between; align-items: center; padding-top: 8px;">
            <button class="settings-btn settings-btn-danger btn-delete-user" data-user="${shell.escapeHtml(uname)}" data-i18n="Delete User" style="height: 34px; font-size: var(--os-text-xs);">
              <i class="bi bi-trash"></i> ${shell.t("Delete User")}
            </button>
            ${u.photo && uname !== this.ownUsername ? `<button class="settings-btn btn-remove-photo" data-human-only data-uid="${Number(u.uid)}" style="height: 34px; font-size: var(--os-text-xs);">${shell.escapeHtml(shell.t("Remove photo from sign-in screen"))}</button>` : ""}
            ${this.privilegeButton(shell, u)}
            <button class="settings-btn settings-btn-primary btn-save-profile" data-user="${shell.escapeHtml(uname)}" data-i18n="Save Profile" style="height: 34px; font-size: var(--os-text-xs);">
              <i class="bi bi-check2"></i> ${shell.t("Save Profile")}
            </button>
          </div>
        </div>
      </div>
    `;
  }

  async render(shell, container) {
    this.shell = shell;
    // Home folder limits: whether this computer can have them, and each account's limit and use.
    const [disk, details, account] = await Promise.all([
      shell.rpc("DiskProtectionRpc.getStatus").catch(() => null),
      shell.rpc("SystemRpc.listUsersWithDetails").catch(() => []),
      shell.rpc("SystemRpc.getMyAccount"), // without it one's own password would be set as somebody else's
    ]);
    // One's own password is changed with the current one, also here.
    this.ownUsername = account?.username || null;
    this.homeLimitsMode = disk?.homeLimitsMode || null;
    const detailByName = new Map((Array.isArray(details) ? details : []).map((d) => [d?.username, d]));
    // A list that can't be read is the page's error, never "no accounts".
    let rawUsers = await shell.rpc("OSConfigurationRpc.getLoginUserRecords");
    if (!Array.isArray(rawUsers) || rawUsers.length === 0) rawUsers = await shell.rpc("SystemRpc.listUsersWithDetails");
    this.users = (Array.isArray(rawUsers) ? rawUsers : []).map(u => {
      if (typeof u === "string") {
        return { username: u, realName: u, shell: "/bin/bash", isAdmin: false };
      }
      const username = u?.username || u?.user || u?.name || "user";
      return {
        username,
        realName: u?.realName || u?.displayName || u?.name || username,
        shell: u?.shell || "/bin/bash",
        isAdmin: Boolean(u?.isAdmin),
        storage: detailByName.get(username)?.storage || u?.homeStorage || u?.storage || null,
        uid: u?.uid,
        photo: u?.photo || null,
        homeLimit: detailByName.get(username)?.homeLimit,
        diskUsage: detailByName.get(username)?.diskUsage
      };
    }).filter(u => u.username !== "root");

    container.innerHTML = `
      <div class="settings-group glass" style="max-width: 820px; margin: 0 auto; width: 100%;">
        <div style="display: flex; justify-content: space-between; align-items: center;">
          <div>
            <h3 class="group-title" data-i18n="User Accounts">${shell.t("User Accounts")}</h3>
            <span data-i18n="Manage local system user profiles and administrator privileges" style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));">${shell.t("Manage local system user profiles and administrator privileges")}</span>
          </div>
          <button class="settings-btn settings-btn-primary" id="btn-show-add-user" data-i18n="Add User" style="height: 34px; font-size: var(--os-text-sm);">
            <i class="bi bi-person-plus-fill"></i> ${shell.t("Add User")}
          </button>
        </div>

        <div id="add-user-form-container" class="${this.activeUserForm ? '' : 'hidden'}" style="display: ${this.activeUserForm ? 'flex' : 'none'}; flex-direction: column; gap: 14px; margin-top: 16px; padding: 18px; border: 1px solid var(--os-border-color, var(--bs-border-color)); border-radius: var(--os-radius-sm); background: var(--os-surface-2, var(--bs-tertiary-bg));">
          <h4 data-i18n="Create New User Account" style="margin: 0; font-size: var(--os-text-base); font-weight: 700; color: var(--os-text-primary, var(--bs-heading-color));">${shell.t("Create New User Account")}</h4>
          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px;">
            <div>
              <label style="font-size: var(--os-text-xs); font-weight: 600; color: var(--os-text-secondary, var(--bs-secondary-color)); margin-bottom: 4px; display: block;" data-i18n="Username *">${shell.t("Username *")}</label>
              <input class="settings-input theme-input" id="new-username" type="text" data-i18n-placeholder="e.g. jdoe" placeholder="${shell.t("e.g. jdoe")}" style="width: 100%;">
            </div>
            <div>
              <label style="font-size: var(--os-text-xs); font-weight: 600; color: var(--os-text-secondary, var(--bs-secondary-color)); margin-bottom: 4px; display: block;" data-i18n="Full Name">${shell.t("Full Name")}</label>
              <input class="settings-input theme-input" id="new-realname" type="text" data-i18n-placeholder="e.g. Jane Doe" placeholder="${shell.t("e.g. Jane Doe")}" style="width: 100%;">
            </div>
            <div>
              <label style="font-size: var(--os-text-xs); font-weight: 600; color: var(--os-text-secondary, var(--bs-secondary-color)); margin-bottom: 4px; display: block;" data-i18n="Password *">${shell.t("Password *")}</label>
              <input class="settings-input theme-input" id="new-password" type="password" data-i18n-placeholder="••••••••" placeholder="••••••••" style="width: 100%;">
            </div>
            <div>
              <label style="font-size: var(--os-text-xs); font-weight: 600; color: var(--os-text-secondary, var(--bs-secondary-color)); margin-bottom: 4px; display: block;" data-i18n="Default Shell">${shell.t("Default Shell")}</label>
              <select class="settings-select form-select" id="new-shell" style="width: 100%;">
                <option value="/bin/bash" data-i18n="/bin/bash">/bin/bash</option>
                <option value="/bin/zsh" data-i18n="/bin/zsh">/bin/zsh</option>
                <option value="/bin/sh" data-i18n="/bin/sh">/bin/sh</option>
              </select>
            </div>
          </div>
          <div style="display: flex; align-items: center; justify-content: space-between; margin-top: 6px;">
            <label style="display: flex; align-items: center; gap: 8px; font-size: var(--os-text-sm); cursor: pointer; user-select: none;">
              <input type="checkbox" id="new-is-admin"> <span data-i18n="Grant Administrator Privileges">${shell.t("Grant Administrator Privileges")}</span>
            </label>
            <div style="display: flex; gap: 8px;">
              <button class="settings-btn" id="btn-cancel-add-user" data-i18n="Cancel" style="height: 32px;">${shell.t("Cancel")}</button>
              <button class="settings-btn settings-btn-primary" id="btn-submit-add-user" data-i18n="Create User" style="height: 32px;">${shell.t("Create User")}</button>
            </div>
          </div>
          <div id="add-user-error" style="color: var(--bs-danger); font-size: var(--os-text-xs); font-weight: 600;"></div>
        </div>

        <div class="user-accounts-list" style="display: flex; flex-direction: column; gap: 12px; margin-top: 16px;">
          ${this.users.map(u => this.renderUserCard(shell, u)).join("")}
          ${this.users.length === 0 ? `<div style="text-align: center; padding: 24px; color: var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="No users found">${shell.t("No users found")}</div>` : ''}
        </div>
      </div>
    `;
  }

  async bindEvents(shell, container) {
    const showAddUserBtn = container.querySelector("#btn-show-add-user");
    const cancelAddUserBtn = container.querySelector("#btn-cancel-add-user");
    const formContainer = container.querySelector("#add-user-form-container");
    const submitAddUserBtn = container.querySelector("#btn-submit-add-user");
    const addUserError = container.querySelector("#add-user-error");

    if (showAddUserBtn) {
      showAddUserBtn.onclick = () => {
        this.activeUserForm = true;
        formContainer.classList.remove("hidden");
        formContainer.style.display = "flex";
        showAddUserBtn.style.display = "none";
      };
    }

    container.querySelectorAll(".btn-user-privilege").forEach((button) => button.addEventListener("click", () => this.changePrivilege(shell, container, button.dataset.user, button)));

    if (cancelAddUserBtn) {
      cancelAddUserBtn.onclick = () => {
        this.activeUserForm = false;
        formContainer.classList.add("hidden");
        formContainer.style.display = "none";
        if (showAddUserBtn) showAddUserBtn.style.display = "block";
        if (addUserError) addUserError.textContent = "";
      };
    }

    if (submitAddUserBtn) {
      submitAddUserBtn.onclick = async () => {
        if (addUserError) addUserError.textContent = "";
        const username = container.querySelector("#new-username")?.value.trim();
        const password = container.querySelector("#new-password")?.value;
        const realName = container.querySelector("#new-realname")?.value.trim();
        const shellPath = container.querySelector("#new-shell")?.value;
        const isAdmin = Boolean(container.querySelector("#new-is-admin")?.checked);

        if (!username || !password) {
          if (addUserError) addUserError.textContent = shell.t("Both username and password are required.");
          return;
        }

        // The home is created while this waits: no second press.
        submitAddUserBtn.disabled = true;
        try {
          await shell.ensureElevated();
          await shell.rpc("SystemRpc.createUser", { username, password, realName, shell: shellPath, isAdmin }, ACCOUNT_CREATE_OR_DELETE);
          this.activeUserForm = false;
          await this.render(shell, container);
          await this.bindEvents(shell, container);
        } catch (err) {
          if (addUserError) addUserError.textContent = accountFailureText(shell, err, "The account was not created");
        } finally {
          submitAddUserBtn.disabled = false;
        }
      };
    }

    // Toggle user details accordion row
    container.querySelectorAll(".user-account-card").forEach(card => {
      const header = card.querySelector(".user-row-header");
      const details = card.querySelector(".user-details-panel");
      const chevron = card.querySelector(".toggle-chevron");
      const toggleBtn = card.querySelector(".btn-toggle-user");

      const toggleAccordion = () => {
        const isExpanded = card.classList.contains("is-expanded");
        if (isExpanded) {
          card.classList.remove("is-expanded");
          details.style.display = "none";
          if (chevron) chevron.style.transform = "rotate(0deg)";
        } else {
          card.classList.add("is-expanded");
          details.style.display = "flex";
          if (chevron) chevron.style.transform = "rotate(180deg)";
        }
      };

      if (header && details) {
        header.onclick = (e) => {
          if (e && e.target && e.target.closest("button") && !e.target.closest(".btn-toggle-user")) return;
          toggleAccordion();
        };
      }

      if (toggleBtn) {
        toggleBtn.onclick = (e) => {
          if (e && e.stopPropagation) e.stopPropagation();
          toggleAccordion();
        };
      }
    });

    // Save profile handler
    container.querySelectorAll(".btn-save-profile").forEach(btn => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const card = btn.closest(".user-account-card");
        const username = card?.dataset.username || btn.dataset.user;
        const realName = card?.querySelector(".edit-realname")?.value.trim();
        const shellPath = card?.querySelector(".edit-shell")?.value;

        try {
          await shell.ensureElevated();
          await shell.rpc("SystemRpc.updateUserProfile", { username, realName, shell: shellPath }, ACCOUNT_CHANGE);
          shell.showStatus?.(shell.t("Profile saved successfully!"), "success");
          await this.render(shell, container);
          await this.bindEvents(shell, container);
        } catch (err) {
          shell.showStatus?.(accountFailureText(shell, err, "The profile was not saved"), "error");
        }
      };
    });

    // Change / Reset password handler
    container.querySelectorAll(".btn-change-password").forEach(btn => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const card = btn.closest(".user-account-card");
        const username = card?.dataset.username || btn.dataset.user;
        const newPasswordInput = card?.querySelector(".edit-new-password");
        const confirmPasswordInput = card?.querySelector(".edit-confirm-password");
        const feedbackBadge = card?.querySelector(".password-feedback-badge");
        const feedbackText = card?.querySelector(".password-feedback-text");

        const showFeedback = (type, msg) => {
          if (feedbackBadge) {
            feedbackBadge.style.display = "inline-flex";
            feedbackBadge.style.alignItems = "center";
            feedbackBadge.style.gap = "4px";
            if (type === "success") {
              feedbackBadge.style.background = "rgba(16, 185, 129, 0.15)";
              feedbackBadge.style.color = "var(--bs-success, #10b981)";
              feedbackBadge.style.border = "1px solid rgba(16, 185, 129, 0.3)";
              feedbackBadge.innerHTML = `<i class="bi bi-check-circle-fill"></i> ${shell.escapeHtml(msg)}`;
            } else if (type === "loading") {
              feedbackBadge.style.background = "rgba(59, 130, 246, 0.15)";
              feedbackBadge.style.color = "var(--bs-primary, #3b82f6)";
              feedbackBadge.style.border = "1px solid rgba(59, 130, 246, 0.3)";
              feedbackBadge.innerHTML = `<i class="bi bi-arrow-repeat spin"></i> ${shell.escapeHtml(msg)}`;
            } else {
              feedbackBadge.style.background = "rgba(239, 68, 68, 0.15)";
              feedbackBadge.style.color = "var(--bs-danger, #ef4444)";
              feedbackBadge.style.border = "1px solid rgba(239, 68, 68, 0.3)";
              feedbackBadge.innerHTML = `<i class="bi bi-exclamation-triangle-fill"></i> ${shell.escapeHtml(msg)}`;
            }
          }
          if (feedbackText) feedbackText.textContent = "";
        };

        const newPass = newPasswordInput?.value;
        const confirmPass = confirmPasswordInput?.value;

        if (!newPass) {
          showFeedback("error", shell.t("Password cannot be empty."));
          return;
        }

        if (confirmPass !== undefined && newPass !== confirmPass) {
          showFeedback("error", shell.t("Passwords do not match."));
          return;
        }

        const own = Boolean(this.ownUsername) && username === this.ownUsername;
        const currentPasswordInput = own ? card?.querySelector(".edit-current-password") : null;
        if (own && !currentPasswordInput?.value) {
          showFeedback("error", shell.t("Please enter your current password."));
          return;
        }

        const origBtnHtml = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = `<i class="bi bi-arrow-repeat spin"></i> <span>${shell.t("Updating...")}</span>`;

        try {
          if (!own) {
            showFeedback("loading", shell.t("Authenticating elevation..."));
            await shell.ensureElevated();
          }
          showFeedback("loading", shell.t("Updating user password..."));
          if (own) {
            await shell.rpc("SystemRpc.changeMyPassword", { currentPassword: currentPasswordInput.value, newPassword: newPass }, ACCOUNT_CHANGE);
            currentPasswordInput.value = "";
          } else {
            await shell.rpc("SystemRpc.setUserPassword", { username, password: newPass }, ACCOUNT_CHANGE);
          }

          btn.innerHTML = `<i class="bi bi-check-circle-fill"></i> <span>${shell.t("Updated!")}</span>`;
          btn.classList.remove("settings-btn-primary");
          btn.classList.add("settings-btn-success");
          showFeedback("success", shell.t("Password updated successfully!"));
          shell.showStatus?.(shell.t("The password of {username} was changed.", { username }), "success");

          if (newPasswordInput) newPasswordInput.value = "";
          if (confirmPasswordInput) confirmPasswordInput.value = "";

          setTimeout(() => {
            btn.disabled = false;
            btn.innerHTML = origBtnHtml;
            btn.classList.remove("settings-btn-success");
            btn.classList.add("settings-btn-primary");
            if (feedbackBadge) feedbackBadge.style.display = "none";
          }, 4000);
        } catch (err) {
          btn.disabled = false;
          btn.innerHTML = origBtnHtml;
          const failure = accountFailureText(shell, err, "The password was not changed");
          showFeedback("error", failure);
          shell.showStatus?.(failure, "error");
        }
      };
    });

    // Home folder limit (administrators; Settings › Users is admin-only)
    container.querySelectorAll(".btn-home-limit-set, .btn-home-limit-off").forEach(btn => {
      btn.onclick = (e) => {
        e?.stopPropagation?.();
        this.setHomeLimit(shell, container, btn.dataset.user, btn.classList.contains("btn-home-limit-off"));
      };
    });

    // Somebody else's photo on the sign-in screen: an administrator can only take it away.
    container.querySelectorAll(".btn-remove-photo").forEach(btn => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        try {
          await shell.ensureElevated();
          await shell.rpc("SystemRpc.removeSignInPhoto", { uid: Number(btn.dataset.uid) });
          await this.render(shell, container);
          await this.bindEvents(shell, container);
        } catch (err) {
          this.log.warn("users.photo.failed", { error: err?.message });
          shell.showStatus?.(shell.t("The photo on the sign-in screen couldn't be changed. Try again."), "error");
        }
      };
    });

    // Delete user handler
    container.querySelectorAll(".btn-delete-user").forEach(btn => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const card = btn.closest(".user-account-card");
        const username = card?.dataset.username || btn.dataset.user;
        const choice = await this.confirmDelete(shell, username);
        if (!choice) return;

        try {
          await shell.ensureElevated();
          shell.showStatus?.(shell.t("Deleting {username}…", { username }), "info");
          const result = await shell.rpc("SystemRpc.deleteUser", { username, erase: choice.option }, ACCOUNT_CREATE_OR_DELETE);
          shell.showStatus?.(this.deletedText(shell, username, result?.data), "success");
          await this.render(shell, container);
          await this.bindEvents(shell, container);
        } catch (err) {
          this.log.warn("users.delete.failed", { error: err?.message });
          shell.showStatus?.(this.deleteErrorText(shell, username, err), "error");
        }
      };
    });
  }

  /** Delete USERNAME? Keeping the data is the default; erasing it is the checkbox, and only a
   * person can answer (user-home-persistence.md, "When an account is deleted").
   * null when not confirmed, else {option: erase too}. Without notes.canErase there is no checkbox. */
  async confirmDelete(shell, username) {
    const notes = await shell.rpc("SystemRpc.userRemovalNotes", { username }).catch(err => {
      this.log.warn("users.delete.notes", { error: err?.message });
      return null;
    });
    const items = [shell.t("Apps other people use stay installed.")];
    // Unknown (Incus did not answer) says it too: it is true either way.
    if (notes?.virtualMachines !== 0) items.push(shell.t("Virtual machines belong to this computer, so they stay."));
    if (notes?.joined) items.push(shell.t("This computer stays joined to its AppMage Account. To leave it, go to Settings › Online Accounts."));
    if (notes?.waitingUploads) items.push(shell.t("Files not uploaded to a cloud drive yet: {count}. They are lost with this account. To keep them, cancel and wait until they are uploaded.", { count: notes.waitingUploads }));
    if (notes?.canErase !== true) {
      const sure = await shell.destructiveDialog(
        shell.t("{username} can no longer sign in. Their files, Boxes and app data are kept on this computer and still use space.", { username }),
        { title: shell.t("Delete {username}?", { username }), items, humanOnly: true,
          labels: { primary: shell.t("Delete user"), secondary: shell.t("Cancel") } });
      return sure ? { option: false } : null;
    }
    return shell.destructiveOptionDialog(
      shell.t("{username} can no longer sign in. Unless you choose to erase them, their files, Boxes and app data are kept on this computer and still use space. An administrator can erase them later in Settings › Storage.", { username }),
      {
        title: shell.t("Delete {username}?", { username }), items, humanOnly: true,
        labels: { primary: shell.t("Delete user"), secondary: shell.t("Cancel") },
        option: { label: shell.t("Also erase this person's files, Boxes and app data. This can't be undone."), primary: shell.t("Delete user and erase data") },
      });
  }

  deletedText(shell, username, data) {
    if (data === "erased") return shell.t("{username} was deleted and their data was erased.", { username });
    if (data === "erasing") return shell.t("{username} was deleted. Their data is still being erased. Settings › Storage shows it until it's gone.", { username });
    if (data === "kept") return shell.t("{username} was deleted. Their data is kept, and Settings › Storage lists it.", { username });
    return shell.t("{username} was deleted.", { username });
  }

  deleteErrorText(shell, username, err) {
    const said = String(err?.message || ""), refused = accountRefusalText(shell, err);
    if (refused) return refused;
    if (/not confirmed yet|not finished yet/i.test(said)) return shell.t("Deleting {username} isn't finished yet. This computer completes it by itself. Check again in a few minutes.", { username });
    if (/can't be identified/i.test(said)) return shell.t("This computer couldn't confirm who asked to erase the data, so nothing was deleted or erased.");
    if (/another account is being changed/i.test(said)) return shell.t("Another account is being changed. Try again in a moment.");
    if (/sign out the user|still running|does not (stop|end)|started again/i.test(said)) return shell.t("{username} is still signed in, or something of theirs is still running. Sign them out, then try again.", { username });
    return shell.t("{username} couldn't be deleted.", { username });
  }

  async save() {
    return { success: true };
  }
}
