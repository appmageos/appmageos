import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { restoreGlobalsAfter } from "./helpers/restore-globals.js";
restoreGlobalsAfter(["document", "localStorage", "Node"], afterAll);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "../../../../../");
const I18N_DIR = path.join(REPO_ROOT, "subsystems/web-runtime/apps/system-ui-server/src/client/i18n");

// Mock DOM environment if not present
function setupMockDom() {
  // Also replace a partial stub another test file may have left behind.
  if (typeof globalThis.document?.createElement !== "function" || typeof globalThis.document?.querySelectorAll !== "function") {
    class MockElement {
      constructor(tagName) {
        this.tagName = (tagName || "div").toUpperCase();
        this.attributes = new Map();
        this.children = [];
        this.childNodes = [];
        this.classList = {
          _classes: new Set(),
          add: (...c) => c.forEach(x => this.classList._classes.add(x)),
          remove: (...c) => c.forEach(x => this.classList._classes.delete(x)),
          contains: (x) => this.classList._classes.has(x),
          toggle: (x, val) => {
            if (val === undefined) val = !this.classList._classes.has(x);
            if (val) this.classList._classes.add(x);
            else this.classList._classes.delete(x);
            return val;
          }
        };
        this.dataset = {};
        this._textContent = "";
      }

      get textContent() {
        if (this.childNodes.length > 0) {
          return this.childNodes.map(n => n.nodeType === 3 ? n.nodeValue : n.textContent).join("");
        }
        return this._textContent;
      }

      set textContent(val) {
        this._textContent = val;
        this.childNodes = [{ nodeType: 3, nodeValue: val }];
      }

      get title() {
        return this.getAttribute("title") || "";
      }

      set title(val) {
        this.setAttribute("title", val);
      }

      setAttribute(k, v) {
        this.attributes.set(k, String(v));
        if (k.startsWith("data-")) {
          const prop = k.slice(5).replace(/-([a-z])/g, (_, g) => g.toUpperCase());
          this.dataset[prop] = String(v);
        }
      }

      getAttribute(k) {
        return this.attributes.get(k) || null;
      }

      hasAttribute(k) {
        return this.attributes.has(k);
      }

      removeAttribute(k) {
        this.attributes.delete(k);
        if (k.startsWith("data-")) {
          const prop = k.slice(5).replace(/-([a-z])/g, (_, g) => g.toUpperCase());
          delete this.dataset[prop];
        }
      }

      appendChild(child) {
        this.children.push(child);
        this.childNodes.push(child);
        child.parentElement = this;
        return child;
      }

      removeChild(child) {
        this.children = this.children.filter(c => c !== child);
        this.childNodes = this.childNodes.filter(c => c !== child);
        return child;
      }

      replaceChildren(...newChildren) {
        this.children = [];
        this.childNodes = [];
        newChildren.forEach(c => this.appendChild(c));
      }

      querySelectorAll(selector) {
        const matches = [];
        const matchSingle = (el) => {
          let isMatch = false;
          if (selector === "[title]" && el.hasAttribute("title")) isMatch = true;
          else if (selector === "[data-tooltip]" && el.hasAttribute("data-tooltip")) isMatch = true;
          else if (selector === "[data-i18n-title]" && el.hasAttribute("data-i18n-title")) isMatch = true;
          else if (selector === "[data-i18n]" && el.hasAttribute("data-i18n")) isMatch = true;
          else if (selector.includes(",")) {
            const parts = selector.split(",").map(p => p.trim());
            for (const part of parts) {
              if (part === "[title]" && el.hasAttribute("title")) { isMatch = true; break; }
              if (part === "[data-tooltip]" && el.hasAttribute("data-tooltip")) { isMatch = true; break; }
              if (part === "[data-i18n-title]" && el.hasAttribute("data-i18n-title")) { isMatch = true; break; }
              if (part === "[data-i18n]" && el.hasAttribute("data-i18n")) { isMatch = true; break; }
              if (part === "[data-bs-title]" && el.hasAttribute("data-bs-title")) { isMatch = true; break; }
              if (part === "[data-i18n-tooltip]" && el.hasAttribute("data-i18n-tooltip")) { isMatch = true; break; }
            }
          }
          if (isMatch) matches.push(el);
          for (const child of el.children) {
            matchSingle(child);
          }
        };
        matchSingle(this);
        return matches;
      }

      querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
      }
    }

    const docEl = new MockElement("html");
    globalThis.document = {
      documentElement: docEl,
      createElement: (tag) => new MockElement(tag),
      querySelectorAll: (sel) => docEl.querySelectorAll(sel),
      querySelector: (sel) => docEl.querySelector(sel)
    };
    globalThis.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };
    globalThis.localStorage = {
      _store: new Map(),
      getItem: (k) => globalThis.localStorage._store.get(k) || null,
      setItem: (k, v) => globalThis.localStorage._store.set(k, String(v)),
      removeItem: (k) => globalThis.localStorage._store.delete(k)
    };
  }
}

describe("Language Switch & Tooltip Re-rendering Multi-Cycle Integrity", () => {
  let translations = {};
  let txManager;

  beforeEach(() => {
    setupMockDom();
    for (const lang of ["en", "es", "ar", "hi", "ta"]) {
      const p = path.join(I18N_DIR, `${lang}.json`);
      translations[lang] = JSON.parse(fs.readFileSync(p, "utf8"));
    }

    txManager = {
      currentLanguage: "en",
      translations,
      t(key) {
        if (!key) return "";
        const dict = this.translations[this.currentLanguage] || {};
        return dict[key] || key;
      },
      applyTranslations(root = document) {
        const tooltipElements = root.querySelectorAll('[title], [data-i18n-title], [data-bs-title], [data-tooltip], [data-i18n-tooltip]');
        tooltipElements.forEach(element => {
          let key = element.getAttribute("data-i18n-title") || element.getAttribute("data-i18n-tooltip") || element.getAttribute("data-raw-label");
          if (!key) {
            key = element.getAttribute("data-tooltip") || element.getAttribute("title") || element.getAttribute("data-bs-title");
            if (key && !key.startsWith("bi bi-")) {
              element.setAttribute("data-i18n-title", key);
            }
          }
          if (key) {
            const translatedText = this.t(key);
            if (element.hasAttribute("title")) {
              element.setAttribute("title", translatedText);
            }
            if (element.hasAttribute("data-bs-title")) {
              element.setAttribute("data-bs-title", translatedText);
            }
            if (element.hasAttribute("data-tooltip")) {
              element.setAttribute("data-tooltip", translatedText);
            }
          }
        });

        const i18nElements = root.querySelectorAll('[data-i18n]');
        i18nElements.forEach(element => {
          const key = element.getAttribute("data-i18n");
          if (!key) return;
          element.textContent = this.t(key);
        });
      }
    };
  });

  test("Tooltips persist original keys and translate accurately across 5 sequential language switches", () => {
    const root = document.createElement("div");
    
    // Simulate buttons with title and data-tooltip (e.g. Screenshot, Dock, Launcher)
    const btnCrop = document.createElement("button");
    btnCrop.setAttribute("title", "Select Crop Area");
    root.appendChild(btnCrop);

    const btnCalc = document.createElement("button");
    btnCalc.setAttribute("data-tooltip", "Calculator");
    root.appendChild(btnCalc);

    const btnSettings = document.createElement("button");
    btnSettings.setAttribute("title", "Settings");
    btnSettings.setAttribute("data-i18n-title", "Settings");
    root.appendChild(btnSettings);

    const lblArea = document.createElement("span");
    lblArea.setAttribute("data-i18n", "Area");
    lblArea.textContent = "Area";
    root.appendChild(lblArea);

    const cycles = ["es", "ar", "hi", "ta", "en"];
    for (const lang of cycles) {
      txManager.currentLanguage = lang;
      txManager.applyTranslations(root);

      const expectedCrop = translations[lang]["Select Crop Area"] || "Select Crop Area";
      const expectedCalc = translations[lang]["Calculator"] || "Calculator";
      const expectedSettings = translations[lang]["Settings"] || "Settings";
      const expectedArea = translations[lang]["Area"] || "Area";

      expect(btnCrop.getAttribute("title")).toBe(expectedCrop);
      expect(btnCrop.getAttribute("data-i18n-title")).toBe("Select Crop Area");

      expect(btnCalc.getAttribute("data-tooltip")).toBe(expectedCalc);
      expect(btnCalc.getAttribute("data-i18n-title")).toBe("Calculator");

      expect(btnSettings.getAttribute("title")).toBe(expectedSettings);
      expect(btnSettings.getAttribute("data-i18n-title")).toBe("Settings");

      expect(lblArea.textContent).toBe(expectedArea);
    }
  });

  test("Dock item reconciliation translates tooltip and data-i18n-title idempotently", () => {
    const dockMock = {
      t: (k) => txManager.t(k),
      reconcileItem(btn, app) {
        const rawLabel = app.name || app.label || "Application";
        const label = this.t(rawLabel);
        btn.title = label;
        btn.dataset.tooltip = label;
        btn.setAttribute("data-tooltip", label);
        btn.setAttribute("data-i18n-title", rawLabel);
      }
    };

    const btn = document.createElement("button");
    const app = { id: "org.appmage.Files", name: "Files" };

    // 1. Initial English
    txManager.currentLanguage = "en";
    dockMock.reconcileItem(btn, app);
    expect(btn.getAttribute("title")).toBe("Files");
    expect(btn.getAttribute("data-tooltip")).toBe("Files");
    expect(btn.getAttribute("data-i18n-title")).toBe("Files");

    // 2. Switch to Spanish
    txManager.currentLanguage = "es";
    dockMock.reconcileItem(btn, app);
    expect(btn.getAttribute("title")).toBe(translations["es"]["Files"]);
    expect(btn.getAttribute("data-tooltip")).toBe(translations["es"]["Files"]);
    expect(btn.getAttribute("data-i18n-title")).toBe("Files");

    // 3. Switch to Arabic
    txManager.currentLanguage = "ar";
    dockMock.reconcileItem(btn, app);
    expect(btn.getAttribute("title")).toBe(translations["ar"]["Files"]);
    expect(btn.getAttribute("data-tooltip")).toBe(translations["ar"]["Files"]);
    expect(btn.getAttribute("data-i18n-title")).toBe("Files");

    // 4. Switch back to English
    txManager.currentLanguage = "en";
    dockMock.reconcileItem(btn, app);
    expect(btn.getAttribute("title")).toBe("Files");
    expect(btn.getAttribute("data-tooltip")).toBe("Files");
    expect(btn.getAttribute("data-i18n-title")).toBe("Files");
  });

  test("OsSystemOverlay cascades onLanguageChanged to all managed instances", () => {
    let launcherRerendered = false;
    let calendarRerendered = false;
    let cloudsyncRerendered = false;
    let systemmonitorRerendered = false;
    let taskrunnerRerendered = false;

    const overlay = {
      instances: {
        launcher: {
          onLanguageChanged(lang, dir) {
            launcherRerendered = (lang === "es" && dir === "ltr");
          }
        },
        calendar: {
          onLanguageChanged(lang, dir) {
            calendarRerendered = (lang === "es");
          }
        },
        cloudsync: {
          onLanguageChanged() {
            cloudsyncRerendered = true;
          }
        },
        systemmonitor: {
          renderContent() {
            systemmonitorRerendered = true;
          }
        },
        tasks: {
          render() {
            taskrunnerRerendered = true;
          }
        }
      },
      onLanguageChanged(language, dir) {
        if (this.instances) {
          for (const [key, instance] of Object.entries(this.instances)) {
            if (typeof instance?.onLanguageChanged === "function") {
              instance.onLanguageChanged(language, dir);
            } else if (typeof instance?.renderContent === "function") {
              instance.renderContent();
            } else if (typeof instance?.render === "function") {
              instance.render();
            }
          }
        }
      }
    };

    overlay.onLanguageChanged("es", "ltr");

    expect(launcherRerendered).toBe(true);
    expect(calendarRerendered).toBe(true);
    expect(cloudsyncRerendered).toBe(true);
    expect(systemmonitorRerendered).toBe(true);
    expect(taskrunnerRerendered).toBe(true);
  });
});
