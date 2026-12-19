import { OfficeRibbonBarBase } from "../../core/OfficeRibbonBarBase.js";

export class SlidesRibbonBar extends OfficeRibbonBarBase {
  constructor(documentComponent) {
    super(documentComponent, "Home");
    this.setTabs(["Home", "Insert", "Design", "Transitions", "Slide Show", "View"]);
  }

  buildTabContent(tabName, container) {
    const doc = this.documentComponent;

    if (tabName === "Home") {
      const grpSlides = this.createGroup(container);
      this.addButton(grpSlides, "bi-plus-square", "New Slide", "Add Slide", () => doc.addNewSlide());
      this.addButton(grpSlides, "bi-trash", "Delete", "Delete Slide", () => doc.deleteActiveSlide());

      const grpClip = this.createGroup(container);
      this.addButton(grpClip, "bi-arrow-counterclockwise", "", "Undo (Ctrl+Z)", () => doc.undo());
      this.addButton(grpClip, "bi-arrow-clockwise", "", "Redo (Ctrl+Y)", () => doc.redo());

      const grpDraw = this.createGroup(container);
      this.addButton(grpDraw, "bi-textarea-t", "Text Box", "Add Text Box", () => doc.addTextBox());
      this.addButton(grpDraw, "bi-square", "Shape", "Add Rectangle", () => doc.addShape("rectangle"));
      this.addButton(grpDraw, "bi-circle", "", "Add Circle", () => doc.addShape("circle"));
      this.addButton(grpDraw, "bi-arrow-right", "", "Add Arrow", () => doc.addShape("arrow"));

    } else if (tabName === "Insert") {
      const grp = this.createGroup(container);
      this.addButton(grp, "bi-image", "Picture", "Insert Picture", () => doc.insertImage());
      this.addButton(grp, "bi-table", "Table", "Insert Table", () => doc.insertTable());
      this.addButton(grp, "bi-bar-chart", "Chart", "Insert Chart", () => doc.insertChart());

    } else if (tabName === "Design") {
      const grp = this.createGroup(container);
      this.addButton(grp, "bi-palette", "Dark Theme", "Apply Dark Theme", () => doc.setTheme("dark"));
      this.addButton(grp, "bi-brightness-high", "Light Theme", "Apply Light Theme", () => doc.setTheme("light"));
      this.addButton(grp, "bi-aspect-ratio", "16:9 Widescreen", "Aspect Ratio", () => doc.setAspectRatio("16:9"));

    } else if (tabName === "Transitions") {
      const grp = this.createGroup(container);
      this.addButton(grp, "bi-magic", "Fade", "Fade Transition", () => {});
      this.addButton(grp, "bi-arrow-left-right", "Push", "Push Transition", () => {});
      this.addButton(grp, "bi-zoom-in", "Zoom", "Zoom Transition", () => {});

    } else if (tabName === "Slide Show") {
      const grp = this.createGroup(container);
      this.addButton(grp, "bi-play-fill", "From Beginning", "Start Slide Show (F5)", () => doc.startSlideShow(0));
      this.addButton(grp, "bi-play", "From Current Slide", "Start from Current (Shift+F5)", () => doc.startSlideShow());

    } else if (tabName === "View") {
      const grp = this.createGroup(container);
      this.addButton(grp, "bi-grid-3x2-gap", "Slide Sorter", "View Slide Sorter", () => {});
      this.addButton(grp, "bi-zoom-in", "Zoom In", "Zoom In", () => doc.adjustZoom(0.1));
      this.addButton(grp, "bi-zoom-out", "Zoom Out", "Zoom Out", () => doc.adjustZoom(-0.1));
    }
  }
}
