import { DesktopComponentBase } from "@appmage/app-sdk";

export class WriterToolbar extends DesktopComponentBase {
  static styles = `
    .wt-ribbon {
      display: flex;
      flex-direction: column;
      background: var(--os-surface-2, #181824);
      user-select: none;
      border-bottom: 1px solid var(--bs-border-color);
      flex-shrink: 0;
    }
    .wt-tabs-row {
      display: flex;
      align-items: center;
      gap: 2px;
      padding: 0 12px;
      height: 28px;
      background: color-mix(in srgb, var(--os-scrim-color) 20%, transparent);
      border-bottom: 1px solid color-mix(in srgb, var(--os-text-primary) 5%, transparent);
    }
    .wt-tab-btn {
      background: transparent;
      border: none;
      color: var(--bs-secondary-color);
      padding: 3px 12px;
      border-radius: 4px 4px 0 0;
      font-size: var(--os-text-xs);
      cursor: pointer;
      font-weight: var(--os-button-weight);
      transition: all var(--os-motion-duration-fast);
    }
    .wt-tab-btn:hover {
      color: var(--bs-body-color);
      background: color-mix(in srgb, var(--os-text-primary) 5%, transparent);
    }
    .wt-tab-btn.active {
      color: var(--os-accent);
      background: var(--os-surface-2, #181824);
      font-weight: 600;
      border-bottom: 2px solid var(--os-accent);
    }
    .wt-content-row {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 12px;
      min-height: 48px;
      overflow-x: auto;
    }
    .wt-group {
      display: flex;
      align-items: center;
      gap: 3px;
      padding-inline-end: 8px;
      border-right: 1px solid color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      position: relative;
    }
    .wt-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
      min-width: 28px;
      height: var(--os-button-height);
      padding: 0 6px;
      border-radius: var(--os-button-radius);
      border: 1px solid transparent;
      background: transparent;
      color: var(--bs-body-color);
      font-size: var(--os-button-size);
      cursor: pointer;
      transition: all var(--os-motion-duration-fast);
    }
    .wt-btn:hover {
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      border-color: color-mix(in srgb, var(--os-text-primary) 15%, transparent);
    }
    .wt-btn.active {
      background: color-mix(in srgb, var(--os-accent) 20%, transparent);
      border-color: var(--os-accent);
      color: var(--os-accent);
    }
    .wt-select {
      height: 28px;
      padding: 0 6px;
      border-radius: var(--os-radius-xs);
      border: 1px solid var(--bs-border-color);
      background: var(--os-surface-1, #13131e);
      color: var(--bs-body-color);
      font-size: var(--os-text-xs);
      outline: none;
    }
  `;

  constructor(controller) {
    super(controller.shellApp);
    this.controller = controller;
    this.activeTab = "Home";
  }

  get activeAdapter() {
    return this.controller.state.activeSession?.engineAdapter;
  }

  render() {
    this.applyStyles("WriterToolbar-style", this.constructor.styles);
    const ribbon = this.el("div", "wt-ribbon");

    const tabsRow = this.el("div", "wt-tabs-row");
    const tabs = ["Home", "Insert", "Layout", "Review", "View"];

    for (const tName of tabs) {
      const tBtn = this.el("button", `wt-tab-btn ${tName === this.activeTab ? "active" : ""}`, this.t(tName));
      tBtn.onclick = () => {
        this.activeTab = tName;
        this.renderRibbonContent(contentRow);
        tabsRow.querySelectorAll(".wt-tab-btn").forEach(b => b.classList.remove("active"));
        tBtn.classList.add("active");
      };
      tabsRow.append(tBtn);
    }

    const contentRow = this.el("div", "wt-content-row");
    this.renderRibbonContent(contentRow);

    ribbon.append(tabsRow, contentRow);
    this.element = ribbon;
    return this.element;
  }

  renderRibbonContent(container) {
    container.replaceChildren();

    const addBtn = (group, icon, label, title, onClick) => {
      const btn = this.el("button", "wt-btn");
      btn.innerHTML = `<i class="bi ${icon}"></i>${label ? `<span>${label}</span>` : ""}`;
      btn.title = title || label;
      btn.onclick = (e) => {
        e.preventDefault();
        onClick();
      };
      group.append(btn);
      return btn;
    };

    const exec = (cmd, val = null) => {
      if (this.activeAdapter?.execFormatting) {
        this.activeAdapter.execFormatting(cmd, val);
      } else {
        document.execCommand(cmd, false, val);
      }
    };

    if (this.activeTab === "Home") {
      // Clipboard
      const grpClip = this.el("div", "wt-group");
      addBtn(grpClip, "bi-arrow-counterclockwise", "", "Undo (Ctrl+Z)", () => this.controller.commands.execute("office.undo"));
      addBtn(grpClip, "bi-arrow-clockwise", "", "Redo (Ctrl+Y)", () => this.controller.commands.execute("office.redo"));
      addBtn(grpClip, "bi-clipboard-check", "Paste", "Paste (Ctrl+V)", () => this.controller.commands.execute("office.paste"));
      addBtn(grpClip, "bi-scissors", "", "Cut (Ctrl+X)", () => this.controller.commands.execute("office.cut"));
      addBtn(grpClip, "bi-clipboard", "", "Copy (Ctrl+C)", () => this.controller.commands.execute("office.copy"));
      container.append(grpClip);

      // Font Family & Size
      const grpFont = this.el("div", "wt-group");
      const fontSelect = this.el("select", "wt-select");
      ["Carlito", "Liberation Sans", "Liberation Serif", "Arial", "Times New Roman", "Courier New"].forEach(f => {
        const opt = this.el("option", "", f);
        opt.value = f;
        fontSelect.append(opt);
      });
      fontSelect.onchange = () => exec("fontName", fontSelect.value);

      const sizeSelect = this.el("select", "wt-select");
      ["8", "9", "10", "11", "12", "14", "16", "18", "24", "32", "48"].forEach(s => {
        const opt = this.el("option", "", s);
        opt.value = s;
        if (s === "11") opt.selected = true;
        sizeSelect.append(opt);
      });
      sizeSelect.onchange = () => exec("fontSize", sizeSelect.value);

      grpFont.append(fontSelect, sizeSelect);

      addBtn(grpFont, "bi-type-bold", "", "Bold (Ctrl+B)", () => exec("bold"));
      addBtn(grpFont, "bi-type-italic", "", "Italic (Ctrl+I)", () => exec("italic"));
      addBtn(grpFont, "bi-type-underline", "", "Underline (Ctrl+U)", () => exec("underline"));
      addBtn(grpFont, "bi-type-strikethrough", "", "Strikethrough", () => exec("strikeThrough"));
      addBtn(grpFont, "bi-paint-bucket", "", "Highlight Color", () => exec("hiliteColor", "#fef08a"));
      container.append(grpFont);

      // Paragraph & Alignment
      const grpPara = this.el("div", "wt-group");
      addBtn(grpPara, "bi-text-left", "", "Align Left (Ctrl+L)", () => exec("justifyLeft"));
      addBtn(grpPara, "bi-text-center", "", "Center (Ctrl+E)", () => exec("justifyCenter"));
      addBtn(grpPara, "bi-text-right", "", "Align Right (Ctrl+R)", () => exec("justifyRight"));
      addBtn(grpPara, "bi-justify", "", "Justify (Ctrl+J)", () => exec("justifyFull"));
      addBtn(grpPara, "bi-list-ul", "", "Bullet List", () => exec("insertUnorderedList"));
      addBtn(grpPara, "bi-list-ol", "", "Numbered List", () => exec("insertOrderedList"));
      container.append(grpPara);

      // Styles
      const grpStyles = this.el("div", "wt-group");
      const styleSelect = this.el("select", "wt-select");
      [
        { label: "Normal", tag: "p" },
        { label: "Heading 1", tag: "h1" },
        { label: "Heading 2", tag: "h2" },
        { label: "Heading 3", tag: "h3" }
      ].forEach(st => {
        const opt = this.el("option", "", st.label);
        opt.value = st.tag;
        styleSelect.append(opt);
      });
      styleSelect.onchange = () => exec("formatBlock", `<${styleSelect.value}>`);
      grpStyles.append(styleSelect);
      container.append(grpStyles);

      // Editing / Find
      const grpEdit = this.el("div", "wt-group");
      addBtn(grpEdit, "bi-search", "Find", "Find (Ctrl+F)", () => this.controller.commands.execute("office.find"));
      addBtn(grpEdit, "bi-arrow-left-right", "Replace", "Replace (Ctrl+H)", () => this.controller.commands.execute("office.replace"));
      container.append(grpEdit);
    } else if (this.activeTab === "Insert") {
      const grp = this.el("div", "wt-group");
      addBtn(grp, "bi-table", "Table", "Insert Table", () => exec("insertHTML", "<table border='1' style='width:100%;border-collapse:collapse;'><tr><td>Cell 1</td><td>Cell 2</td></tr><tr><td>Cell 3</td><td>Cell 4</td></tr></table><p></p>"));  // i18n-ignore: inserted into the user's document, not UI
      addBtn(grp, "bi-image", "Image", "Insert Picture", () => {
        const url = "";
        if (url) exec("insertImage", url);
      });
      addBtn(grp, "bi-link-45deg", "Link", "Insert Hyperlink (Ctrl+K)", () => {
        const url = "";
        if (url) exec("createLink", url);
      });
      addBtn(grp, "bi-file-break", "Page Break", "Insert Page Break", () => exec("insertHorizontalRule"));
      container.append(grp);
    } else if (this.activeTab === "Layout") {
      const grp = this.el("div", "wt-group");
      addBtn(grp, "bi-aspect-ratio", "Margins", "Page Margins", () => {});
      addBtn(grp, "bi-arrow-repeat", "Orientation", "Portrait / Landscape", () => {});
      addBtn(grp, "bi-file-text", "Size", "Letter / A4", () => {});
      container.append(grp);
    } else if (this.activeTab === "Review") {
      const grp = this.el("div", "wt-group");
      addBtn(grp, "bi-spellcheck", "Spelling", "Check Spelling & Grammar (F7)", () => {});
      addBtn(grp, "bi-chat-left-text", "Comment", "New Comment", () => {});
      container.append(grp);
    } else if (this.activeTab === "View") {
      const grp = this.el("div", "wt-group");
      addBtn(grp, "bi-zoom-in", "Zoom In", "Zoom In (Ctrl++)", () => this.controller.adjustZoom(0.1));
      addBtn(grp, "bi-zoom-out", "Zoom Out", "Zoom Out (Ctrl+-)", () => this.controller.adjustZoom(-0.1));
      addBtn(grp, "bi-aspect-ratio", "100%", "Reset Zoom (Ctrl+0)", () => this.controller.setZoom(1.0));
      container.append(grp);
    }
  }

  updateState(session) {
    // Sync active style states
  }
}
