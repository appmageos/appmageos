import { OfficeRibbonBarBase } from "../../core/OfficeRibbonBarBase.js";

export class WriterRibbonBar extends OfficeRibbonBarBase {
  constructor(documentComponent) {
    super(documentComponent, "Home");
    this.setTabs(["Home", "Insert", "Layout", "Review", "View"]);
  }

  showTracking(on) {
    this.trackButton?.setAttribute("aria-pressed", String(on));
    this.trackButton?.classList.toggle("active", on);
  }

  buildTabContent(tabName, container) {
    const doc = this.documentComponent;

    if (tabName === "Home") {
      // 1. History & Clipboard Group
      const grpClip = this.createGroup(container);
      this.addButton(grpClip, "bi-arrow-counterclockwise", "", "Undo (Ctrl+Z)", () => doc.undo());
      this.addButton(grpClip, "bi-arrow-clockwise", "", "Redo (Ctrl+Y)", () => doc.redo());
      this.addSeparator(grpClip);
      this.addButton(grpClip, "bi-clipboard-check", "Paste", "Paste (Ctrl+V)", () => document.execCommand("paste"));
      this.addButton(grpClip, "bi-scissors", "", "Cut (Ctrl+X)", () => document.execCommand("cut"));
      this.addButton(grpClip, "bi-clipboard", "", "Copy (Ctrl+C)", () => document.execCommand("copy"));

      // 2. Font & Typography Group
      const grpFont = this.createGroup(container);
      const fonts = ["Carlito", "Liberation Sans", "Liberation Serif", "Outfit", "Arial", "Times New Roman", "Courier New"];
      this.addSelect(grpFont, fonts, "Carlito", (font) => doc.execFormatting("fontName", font), "Font");

      const sizes = ["8", "9", "10", "11", "12", "14", "16", "18", "24", "32", "48"];
      this.addSelect(grpFont, sizes, "11", (size) => doc.execFormatting("fontSize", size), "Font size");

      this.addButton(grpFont, "bi-type-bold", "", "Bold (Ctrl+B)", () => doc.execFormatting("bold"));
      this.addButton(grpFont, "bi-type-italic", "", "Italic (Ctrl+I)", () => doc.execFormatting("italic"));
      this.addButton(grpFont, "bi-type-underline", "", "Underline (Ctrl+U)", () => doc.execFormatting("underline"));
      this.addButton(grpFont, "bi-type-strikethrough", "", "Strikethrough", () => doc.execFormatting("strikeThrough"));
      this.addButton(grpFont, "bi-paint-bucket", "", "Highlight", () => doc.execFormatting("hiliteColor", "#fef08a"));

      // 3. Paragraph & Alignment Group
      const grpPara = this.createGroup(container);
      this.addButton(grpPara, "bi-text-left", "", "Align Left (Ctrl+L)", () => doc.execFormatting("justifyLeft"));
      this.addButton(grpPara, "bi-text-center", "", "Center (Ctrl+E)", () => doc.execFormatting("justifyCenter"));
      this.addButton(grpPara, "bi-text-right", "", "Align Right (Ctrl+R)", () => doc.execFormatting("justifyRight"));
      this.addButton(grpPara, "bi-justify", "", "Justify (Ctrl+J)", () => doc.execFormatting("justifyFull"));
      this.addSeparator(grpPara);
      this.addButton(grpPara, "bi-list-ul", "", "Bullet List", () => doc.execFormatting("insertUnorderedList"));
      this.addButton(grpPara, "bi-list-ol", "", "Numbered List", () => doc.execFormatting("insertOrderedList"));

      // 4. Styles Group
      const grpStyles = this.createGroup(container);
      const styles = [
        { label: "Normal Text", value: "p" },
        { label: "Heading 1", value: "h1" },
        { label: "Heading 2", value: "h2" },
        { label: "Heading 3", value: "h3" }
      ];
      this.addSelect(grpStyles, styles, "p", (tag) => doc.execFormatting("formatBlock", `<${tag}>`), "Paragraph style");

      // 5. Editing Group
      const grpEdit = this.createGroup(container);
      this.addButton(grpEdit, "bi-search", "Find", "Find Text (Ctrl+F)", () => doc.find(false));
      this.addButton(grpEdit, "bi-arrow-left-right", "Replace", "Replace Text (Ctrl+H)", () => doc.find(true));

    } else if (tabName === "Insert") {
      const grp = this.createGroup(container);
      this.addButton(grp, "bi-table", "Table", "Insert Table", () => doc.insertTable());
      this.addButton(grp, "bi-image", "Picture", "Insert Picture", () => doc.shellApp?.choosePicture?.(doc));
      this.addButton(grp, "bi-link-45deg", "Link", "Insert Link (Ctrl+K)", async () => {
        const url = await doc.shellApp?.showPromptDialog?.("Insert Link", "Enter Web URL (https://...):");
        if (url) doc.insertLink(url);
      });
      this.addButton(grp, "bi-file-break", "Page Break", "Insert Page Break", () => doc.insertPageBreak());

    } else if (tabName === "Layout") {
      const grp = this.createGroup(container);
      this.addButton(grp, "bi-file-text", "Page Setup", "Paper size, orientation and margins", () => doc.pageSetup());

    } else if (tabName === "Review") {
      const grp = this.createGroup(container);
      this.addButton(grp, "bi-chat-left-text", "New Comment", "Comment on the selected text (Ctrl+Alt+M)", () => doc.newComment());
      this.trackButton = this.addButton(grp, "bi-clock-history", "Track Changes", "Mark every change so it can be accepted or rejected", () => doc.setTrackChanges(!doc.tracksChanges));
      this.showTracking(doc.tracksChanges);

    } else if (tabName === "View") {
      const grp = this.createGroup(container);
      this.addButton(grp, "bi-zoom-in", "Zoom In", "Zoom In (Ctrl++)", () => doc.adjustZoom(0.1));
      this.addButton(grp, "bi-zoom-out", "Zoom Out", "Zoom Out (Ctrl+-)", () => doc.adjustZoom(-0.1));
      this.addButton(grp, "bi-aspect-ratio", "100%", "Reset Zoom (Ctrl+0)", () => doc.setZoom(1.0));
      this.addButton(grp, "bi-list-columns", "Outline", "Document Outline (Ctrl+Shift+H)", () => doc.toggleOutline());
    }
  }
}
