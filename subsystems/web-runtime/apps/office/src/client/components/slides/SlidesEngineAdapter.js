import { DesktopComponentBase } from "@appmage/app-sdk";
import { SlidesRibbonBar } from "./SlidesRibbonBar.js";

export class SlidesEngineAdapter extends DesktopComponentBase {
  static styles = `
    .oof-slides-root {
      display: flex;
      flex-direction: column;
      inline-size: 100%;
      block-size: 100%;
      overflow: hidden;
      position: relative;
      background: var(--os-surface-0, var(--bs-body-bg, #0f0f14));
    }
    .oof-slides-canvas-wrap {
      flex: 1 1 auto;
      min-block-size: 0;
      position: relative;
      overflow: hidden;
      display: flex;
      flex-direction: column;
    }
    .oof-slides-canvas-wrap .univer-header-layout,
    .oof-slides-canvas-wrap .univer-workbench-header {
      display: none !important;
    }
    .oof-slides-canvas-wrap .univer-workbench {
      flex: 1 1 auto;
      height: 100% !important;
      width: 100% !important;
    }
  `;

  constructor(session, shellApp) {
    super(shellApp);
    this.session = session;
    this._disposed = false;
    this.shellApp = shellApp;
    this.container = null;
    this.univerInstance = null;
    this.currentSlideUnit = null;
    this.vendor = null;
    this.ribbonBar = new SlidesRibbonBar(this);
  }

  loadVendor() { return import(new URL("../../vendor/entry-slides.js", import.meta.url).href); }

  async mount(containerElement) {
    if (this._disposed) return;
    this.container = containerElement;
    this.applyStyles("SlidesEngineAdapter-style", this.constructor.styles);

    const root = this.el("div", "oof-slides-root");

    // 1. Mount PowerPoint Ribbon Bar
    const ribbonEl = this.ribbonBar.render();
    root.append(ribbonEl);

    // 2. Mount Slides Canvas Wrapper
    this.canvasWrapper = this.el("div", "oof-slides-canvas-wrap");
    root.append(this.canvasWrapper);

    this.container.replaceChildren(root);

    // Dynamically load bundled Univer Slides vendor module
    if (!this.vendor) {
      const vendor = await this.loadVendor();
      if (this._disposed) return;
      this.vendor = vendor;
      this.loadStylesheet(new URL("../../vendor/entry-slides.css", import.meta.url).href);
    }
  }

  loadStylesheet(href) {
    if (!document.querySelector(`link[href="${href}"]`)) {
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = href;
      document.head.append(link);
    }
  }

  initUniver(slideData) {
    const {
      Univer,
      UniverInstanceType,
      UniverRenderEnginePlugin,
      UniverUIPlugin,
      UniverDocsPlugin,
      UniverDocsUIPlugin,
      UniverSlidesPlugin,
      UniverSlidesUIPlugin,
      Tools,
      LocaleType,
      UniverDesignEnUS,
      UniverUIEnUS,
      UniverDocsUIEnUS,
      UniverSlidesUIEnUS
    } = this.vendor;

    this.destroyUniver();

    const locales = {
      [LocaleType.EN_US]: Tools.deepMerge({}, UniverDesignEnUS, UniverUIEnUS, UniverDocsUIEnUS, UniverSlidesUIEnUS)
    };

    this.univerInstance = new Univer({
      locale: LocaleType.EN_US,
      locales,
      theme: { colorScheme: "default" }
    });

    this.univerInstance.registerPlugin(UniverRenderEnginePlugin);
    this.univerInstance.registerPlugin(UniverUIPlugin, {
      container: this.canvasWrapper,
      header: false,
      footer: true
    });
    this.univerInstance.registerPlugin(UniverDocsPlugin, { hasScroll: false });
    this.univerInstance.registerPlugin(UniverDocsUIPlugin);
    this.univerInstance.registerPlugin(UniverSlidesPlugin);
    this.univerInstance.registerPlugin(UniverSlidesUIPlugin);

    const unitType = UniverInstanceType?.UNIVER_SLIDE ?? 3;
    this.currentSlideUnit = this.univerInstance.createUnit(unitType, slideData);
  }

  async createNew() {
    if (!this.vendor || !this.canvasWrapper) return;
    const defaultData = {
      id: "slide-unit-01",
      title: this.session.title || "Untitled Presentation",
      pageSize: { width: 960, height: 540 },
      body: {
        pages: {
          "slide-1": {
            id: "slide-1",
            pageType: 0,
            zIndex: 1,
            title: "AppMageOS Presentation",
            description: "Slide 1",
            pageBackgroundFill: {
              rgb: "#1e293b"
            },
            pageElements: {
              "title-box": {
                id: "title-box",
                zIndex: 1,
                left: 80,
                top: 120,
                width: 800,
                height: 100,
                title: "Title",
                description: "",
                type: 2,
                richText: {
                  text: this.session.title || "AppMageOS Presentation"
                }
              },
              "subtitle-box": {
                id: "subtitle-box",
                zIndex: 2,
                left: 80,
                top: 240,
                width: 800,
                height: 80,
                title: "Subtitle",
                description: "",
                type: 2,
                richText: {
                  text: "Click to add presentation content"
                }
              }
            }
          }
        },
        pageOrder: ["slide-1"]
      }
    };
    this.initUniver(defaultData);
  }

  async open(serializedData) {
    await this.createNew();
  }

  addNewSlide() {
    this.shellApp.markActiveTabDirty(true);
  }

  deleteActiveSlide() {
    this.shellApp.markActiveTabDirty(true);
  }

  addTextBox() {
    this.shellApp.markActiveTabDirty(true);
  }

  addShape(shapeType) {
    this.shellApp.markActiveTabDirty(true);
  }

  destroyUniver() {
    if (this.univerInstance) {
      try {
        this.univerInstance.dispose();
      } catch {}
      this.univerInstance = null;
      this.currentSlideUnit = null;
    }
  }

  destroy() {
    this._disposed = true;
    this.destroyUniver();
  }
}
