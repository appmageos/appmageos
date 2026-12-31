/**
 * The document editor's own words in the person's language, under the names the editor gives them. What is not listed
 * stays as the editor has it. The texts keep the editor's own places for values, such as {count, plural, ...}.
 */
export function writerWords(t, language = "en") {
  const cut = t("Cut"), copy = t("Copy"), paste = t("Paste"), remove = t("Delete"), top = t("Top"), bottom = t("Bottom"), left = t("Left"), right = t("Right");
  const wraps = { inLineWithText: t("In Line with Text"), squareLeft: t("Square Left"), squareRight: t("Square Right"), behindText: t("Behind Text"), inFrontOfText: t("In Front of Text") };
  return {
    _lang: language,
    common: {
      cancel: t("Cancel"), ok: t("OK"), add: t("Add"), insert: t("Insert"), apply: t("Apply"), close: t("Close"), delete: remove, update: t("Update"), save: t("Save"),
      retry: t("Retry"), send: t("Send"), edit: t("Edit"), comment: t("Comment"), reply: t("Reply"), accept: t("Accept"), reject: t("Reject"), dismiss: t("Dismiss"),
      change: t("Change"), closeDialog: t("Close dialog")
    },
    statusBar: {
      label: t("Document status"), shown: t("What the status bar shows"), page: t("Page {page} of {count}"),
      words: t("{count, plural, one {# word} other {# words}}"), characters: t("{count, plural, one {# character} other {# characters}}"),
      readingTime: t("~{minutes} min read"), readingTimeAria: t("Estimated {minutes} minute read"),
      parts: { page: t("Page number"), words: t("Word count"), chars: t("Character count"), readingTime: t("Reading time"), readability: t("Readability") },
      zoomIn: t("Zoom in"), zoomOut: t("Zoom out"), zoomPresets: t("Zoom level")
    },
    contextMenu: { textMenuAriaLabel: t("Text editing menu"), cut, copy, paste, pastePlainText: t("Paste as Plain Text"), delete: remove, selectAll: t("Select All"), comment: t("Comment") },
    comments: {
      resolved: t("Resolved"), resolve: t("Resolve"), reopen: t("Reopen"), moreOptions: t("More options"), unknown: t("Unknown"), addComment: t("Add a comment..."),
      replyPlaceholder: t("Reply or add others with @"), replyCount: t("{count, plural, one {# reply} other {# replies}}")
    },
    sidebar: { ariaLabel: t("Comments and changes") },
    trackedChanges: {
      previous: t("Previous change"), next: t("Next change"), acceptAll: t("Accept all changes"), rejectAll: t("Reject all changes"), unknown: t("Unknown"),
      replaced: t("Replaced"), with: t("with"), added: t("Added"), deleted: t("Deleted")
    },
    hyperlinkPopup: { displayTextPlaceholder: t("Display text"), copyLink: t("Copy link"), editLink: t("Edit link"), removeLink: t("Remove link") },
    headerFooter: {
      header: t("Header"), footer: t("Footer"), options: t("Options"), insertPageNumber: t("Insert current page number"), insertTotalPages: t("Insert total page count"),
      differentFirstPage: t("Different first page"), differentEvenOdd: t("Different odd & even pages"), remove: t("Remove {label}"), closeEditing: t("Close {label} editing")
    },
    footnote: { editTitle: t("Edit footnote"), editEndnoteTitle: t("Edit endnote") },
    imageWrap: {
      inline: wraps.inLineWithText, floatLeft: wraps.squareLeft, floatRight: wraps.squareRight, topAndBottom: t("Top and Bottom"), behindText: wraps.behindText,
      inFrontOfText: wraps.inFrontOfText, tooltipPrefix: t("Wrap: {label}"), menu: { ...wraps, ariaLabel: t("Image layout options") },
      menuDesc: {
        inLineWithText: t("The image stands in the line like a letter"), squareLeft: t("The image is on the left, the text beside it"),
        squareRight: t("The image is on the right, the text beside it"), behindText: t("The image is behind the text"), inFrontOfText: t("The image covers the text")
      }
    },
    imageTransform: {
      tooltip: t("Rotate or flip"), rotateClockwise: t("Rotate clockwise"), rotateCounterClockwise: t("Rotate counter-clockwise"),
      flipHorizontal: t("Flip horizontal"), flipVertical: t("Flip vertical")
    },
    table: {
      insertRowAbove: t("Insert row above"), insertRowBelow: t("Insert row below"), insertColumnLeft: t("Insert column left"), insertColumnRight: t("Insert column right"),
      deleteRow: t("Delete row"), deleteColumn: t("Delete column"), deleteTable: t("Delete table"), mergeCells: t("Merge cells"), splitCell: t("Split cell")
    },
    dialogs: {
      pageSetup: {
        title: t("Page Setup"), pageSize: t("Page size"), sizeLabel: t("Size"), custom: t("Custom"), orientation: t("Orientation"), portrait: t("Portrait"), landscape: t("Landscape"),
        margins: t("Margins"), top, bottom, left, right, pageColor: t("Page color"), pageColorReset: t("None")
      },
      findReplace: {
        titleFind: t("Find"), titleFindReplace: t("Find and Replace"), findLabel: t("Find:"), findPlaceholder: t("Enter text to find..."), findAriaLabel: t("Find text"),
        findPrevious: t("Find previous"), findPreviousTitle: t("Find Previous (Shift+Enter)"), findNext: t("Find next"), findNextTitle: t("Find Next (Enter)"),
        matchCount: t("{current} of {total} matches"), noResults: t("No results found"), replaceLabel: t("Replace:"), replacePlaceholder: t("Enter replacement text..."),
        replaceAriaLabel: t("Replace text"), replaceButton: t("Replace"), replaceCurrentTitle: t("Replace current match"), replaceAllButton: t("Replace All"),
        replaceAllTitle: t("Replace all matches"), matchCase: t("Match case"), wholeWords: t("Whole words"), useRegex: t("Regular expression"), toggleReplace: t("+ Replace")
      },
      hyperlink: {
        titleEdit: t("Edit Hyperlink"), titleInsert: t("Insert Hyperlink"), tabWebAddress: t("Web Address"), tabBookmark: t("Bookmark"),
        urlHint: t("Enter a web address, email (mailto:), or phone (tel:)"), bookmarkLabel: t("Bookmark"), bookmarkPlaceholder: t("Select a bookmark..."),
        displayTextLabel: t("Display text"), displayTextPlaceholder: t("Text to display (optional)"), displayTextHint: t("Leave empty to use the selected text"),
        tooltipLabel: t("Tooltip (optional)"), tooltipPlaceholder: t("Text shown on hover"), removeLink: t("Remove link"),
        invalidUrl: t("Please enter a valid URL"), urlRequired: t("URL is required")
      }
    },
    ruler: {
      horizontal: t("Horizontal ruler"), vertical: t("Vertical ruler"), firstLineIndent: t("First line indent"), leftIndent: t("Left indent"), rightIndent: t("Right indent"),
      topMargin: t("Top margin"), bottomMargin: t("Bottom margin")
    },
    editor: { contentLabel: t("Document content"), linkRemoved: t("Link removed"), linkCopied: t("Link copied to clipboard") }
  };
}
