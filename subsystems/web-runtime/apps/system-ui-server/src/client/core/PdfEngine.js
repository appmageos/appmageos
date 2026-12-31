// The one PDF engine of the OS (pdf.js, /vendor/entry-pdf.js), loaded when the first PDF is shown. It draws pages on a
// canvas. The scripts, forms and links of a file stay data: nothing in a PDF runs, and it asks no server.

let loading = null;

/** The engine; a failed load can be tried again. */
export function loadPdfEngine() {
  loading ||= import("/vendor/entry-pdf.js").then(({ pdfjsLib }) => {
    pdfjsLib.GlobalWorkerOptions.workerSrc = "/vendor/pdf.worker.mjs";
    return pdfjsLib;
  }).catch(error => { loading = null; throw error; });
  return loading;
}
