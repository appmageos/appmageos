import { DesktopComponentBase } from "@appmage/app-sdk";

export class FileBreadcrumbs extends DesktopComponentBase {
  static styles = `
    .ofm-breadcrumbs {
      display: flex;
      align-items: center;
      gap: 4px;
      inline-size: 100%;
      block-size: 32px;
      background: color-mix(in srgb, var(--os-scrim-color) 15%, transparent);
      border: 1px solid var(--fm-border);
      border-radius: var(--os-radius-sm);
      padding-inline: 8px;
      overflow: hidden;
      cursor: text;
    }
    
    /* Segment Buttons */
    .ofm-breadcrumb-segment {
      background: transparent;
      border: 0;
      border-radius: var(--os-radius-xs);
      color: var(--fm-text);
      font-size: var(--os-text-sm);
      padding: 2px 6px;
      cursor: pointer;
      white-space: nowrap;
    }
    .ofm-breadcrumb-segment:hover {
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
    }
    .ofm-breadcrumb-separator {
      color: var(--fm-text-muted);
      font-size: var(--os-text-xs);
      user-select: none;
    }

    /* Typable Input Mode */
    .ofm-address-input-wrap {
      display: flex;
      flex: 1 1 auto;
      position: relative;
      inline-size: 100%;
      block-size: 100%;
    }
    .ofm-address-input {
      inline-size: 100%;
      block-size: 100%;
      background: transparent;
      border: 0;
      color: var(--fm-text);
      font-family: inherit;
      font-size: var(--os-field-size);
      outline: none;
    }
  `;

  constructor(config) {
    super(config);
    this.app = config.app;
    this.container = null;
    this.path = "";
    this.editMode = false;
    
    this.applyStyles("FileBreadcrumbs-style", this.constructor.styles);
  }

  async initialize() {
    this.container = this.el("div", "ofm-breadcrumbs");
    
    // Switch to edit mode on double-click
    this.container.addEventListener("dblclick", (e) => {
      if (e.target.closest(".ofm-breadcrumb-segment")) return;
      this.enableEditMode();
    });

    this.render();
    await super.initialize();
  }

  setPath(path) {
    this.path = path;
    this.editMode = false;
    this.render();
  }

  enableEditMode() {
    this.editMode = true;
    this.render();
  }

  disableEditMode() {
    this.editMode = false;
    this.render();
  }

  render() {
    this.container.replaceChildren();

    if (this.editMode) {
      this.renderInput();
    } else {
      this.renderSegments();
    }
    return this.container;
  }

  /** The named place this path is in (Home, a Cloud Drive), longest match first; null for none. */
  placeFor(target) {
    const roots = this.app?.sidebar?.placeRoots?.() || [];
    let best = null;
    for (const root of roots) {
      const base = String(root.path || "").replace(/\/+$/, "");
      if (!base.startsWith("/")) continue;
      if ((target === base || target.startsWith(base + "/")) && (!best || base.length > best.base.length)) best = { ...root, base };
    }
    return best;
  }

  renderSegments() {
    // 2026-12-09: inside Home or a Cloud Drive the trail starts at the place's name, not at
    // /home/<login> or /run/appmage/cloud-drives/<uid>/<drive id>.
    const place = this.placeFor(this.path);
    const segments = (place ? this.path.slice(place.base.length) : this.path).split("/").filter(Boolean);

    // Root Segment
    const rootBtn = this.button("ofm-breadcrumb-segment", `<i class="bi bi-${this.escapeHtml(place ? place.icon : "hdd")}"></i>`, () => {
      this.app.navigateTo(place ? place.base : "/");
    });
    if (place) {
      rootBtn.dataset.place = place.base;
      rootBtn.append(" ", this.el("span", "", place.label));
    }
    this.container.appendChild(rootBtn);

    let cumulativePath = place ? place.base : "";
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      cumulativePath += "/" + seg;

      const sep = this.el("span", "ofm-breadcrumb-separator", "/");
      const targetPath = cumulativePath;
      
      // a folder name is text, never markup (usage: S1)
      const btn = this.button("ofm-breadcrumb-segment", "", () => {
        this.app.navigateTo(targetPath);
      });
      btn.textContent = seg;

      this.container.append(sep, btn);
    }
  }

  renderInput() {
    const wrap = this.el("div", "ofm-address-input-wrap");
    const input = this.el("input", "ofm-address-input");
    input.type = "text";
    input.value = this.path;
    
    wrap.appendChild(input);
    this.container.appendChild(wrap);

    // Auto focus and select input text
    setTimeout(() => {
      input.focus();
      input.select();
    }, 10);

    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        const val = input.value.trim();
        if (val) {
          this.app.navigateTo(val);
        }
        this.disableEditMode();
      } else if (e.key === "Escape") {
        this.disableEditMode();
      }
    });

    input.addEventListener("blur", () => {
      // Small timeout to allow potential clicks on elements
      setTimeout(() => this.disableEditMode(), 200);
    });
  }

  async renderElement() {
    return this.container;
  }
}
