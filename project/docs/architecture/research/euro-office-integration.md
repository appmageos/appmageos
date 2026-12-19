---
title: Euro Office Integration Research
status: approved
date: 2026-06-25
description: Research into client-side office document editing and ONLYOFFICE WebAssembly integration.
guide: architecture
version: 0.1.0
last_updated: 2026-06-25
maturity: concept
---

# Euro Office Integration Research

This document provides a comprehensive analysis of the client-side Euro-Office (ONLYOFFICE WebAssembly) integration for AppMageOS, verifying its current state, viability, safety, and source origin.

---

## 1. Current State of the Office Applications
Currently, the overhauled office applications in the `system-ui-server` are simple web-native mock implementations:
*   **Current office surface** (`subsystems/web-runtime/apps/office/src/client/components/OsOfficeApp.js`): The earlier separate Writer, Calc, and Impress prototypes no longer exist. The current unified Office surface must be evaluated against its present implementation rather than those removed components.

AppMageOS does not currently have OnlyOffice or Euro-Office integrated. The `office://` scheme in `subsystems/web-runtime/shell/src/file_access.rs` remains the relevant native integration hook; the former offline-assets setup script has been removed.

---

## 2. Technical Viability: How ONLYOFFICE Client-Side Works
ONLYOFFICE normally operates under a client-server architecture:
1.  **Frontend**: Browser client loads `api.js` and creates an editor frame.
2.  **Backend**: ONLYOFFICE Document Server coordinates file loading, saving, rendering logic, and collaborative changes.

To run ONLYOFFICE entirely client-side without any backend Document Server, two core components are needed:
1.  **The Editor Bundle (`onlyoffice-editor`)**: A customized, patched compilation of ONLYOFFICE's web application that runs inside the client browser. It intercepts the backend WebSocket/HTTP traffic and bridges it directly to a local Javascript mock server.
2.  **The File Converter (`x2t-wasm`)**: A WebAssembly port of the native ONLYOFFICE `x2t` C++ conversion utility. This runs inside a Web Worker, translating office files (e.g. `.docx`) to/from OnlyOffice's internal binary document structure (`Editor.bin`).

### Loading Sequence Flow
1.  The application loads the document binary from local disk via `FileManagerRpc.readFile` as base64.
2.  The document base64 data is sent to the `x2t-worker` Web Worker.
3.  The Web Worker writes the file into the virtual Emscripten filesystem (`FS.writeFile`).
4.  The Web Worker creates a `params.xml` task configuration file:
    ```xml
    <?xml version="1.0" encoding="utf-8"?>
    <TaskQueueDataConvert>
      <m_sFileFrom>/tmp/input.docx</m_sFileFrom>
      <m_sFileTo>/tmp/Editor.bin</m_sFileTo>
      <m_nFormatFrom>65</m_nFormatFrom> <!-- DOCX format code -->
      <m_nFormatTo>64</m_nFormatTo>     <!-- ONLYOFFICE Internal Binary format -->
    </TaskQueueDataConvert>
    ```
5.  The Web Worker calls the Emscripten module `callMain(["params.xml"])` to run `x2t.wasm`.
6.  The Web Worker reads the output `Editor.bin` from the virtual filesystem (`FS.readFile`) and passes the binary back to the main thread.
7.  The main thread wraps the `Editor.bin` data inside a local `Blob` URL.
8.  The application calls `new DocsAPI.DocEditor(...)` with the Blob URL.
9.  The custom `api.js` intercepts ONLYOFFICE's internal `auth` message and responds with `documentOpen` pointing to the virtual Blob URL, loading the editor canvas.

---

## 3. Provenance & Safety Analysis

### Origin of Binaries
We obtain the pre-built, patched bundles from the official releases of the **CryptPad** project:
*   **ONLYOFFICE Editor Bundle**: [cryptpad/onlyoffice-editor](https://github.com/cryptpad/onlyoffice-editor) (specifically `v9.2.0.119+5`).
*   **x2t WebAssembly Converter**: [cryptpad/onlyoffice-x2t-wasm](https://github.com/cryptpad/onlyoffice-x2t-wasm) (specifically `v7.3+1`).

CryptPad is a privacy-first, fully encrypted open-source collaborative suite developed by *XWiki SAS* and funded by research grants (including the NLnet Foundation and BMBF). 

### Safety Verification
1.  **Fully Sandbox-Compliant**: The entire ONLYOFFICE editor runs client-side inside the WebKitGTK container (`shell`). WebKitGTK enforces native web sandboxing.
2.  **No Server-Side Network Requirements**: Unlike traditional ONLYOFFICE Document Servers, this solution does not require opening ports, running node/docker servers inside the VM, or making outbound calls to external SaaS providers.
3.  **Local Execution**: Both the text editing GUI and the document file conversions happen locally inside the guest browser instance, ensuring user document data never leaves the client VM.

---

## 4. Format Codes Lookup Table (ONLYOFFICE `x2t`)
For constructing the `params.xml` task files, the following format codes (defined in ONLYOFFICE's `OfficeFileFormats.h`) are utilized:

| Format Code (Hex) | Format Code (Dec) | File Extension | Description |
| :--- | :--- | :--- | :--- |
| `0x0001` | `1` | `.docx` | Office Open XML Document |
| `0x0002` | `2` | `.doc` | Word Binary Format |
| `0x0004` | `4` | `.odt` | OpenDocument Text |
| `0x0040` | `64` | `Editor.bin` | Internal Document Binary |
| `0x0100` | `256` | `.xlsx` | Office Open XML Spreadsheet |
| `0x0200` | `512` | `.xls` | Excel Binary Format |
| `0x0400` | `1024` | `.ods` | OpenDocument Spreadsheet |
| `0x0800` | `2048` | `Editor.bin` | Internal Spreadsheet Binary |
| `0x1000` | `4096` | `.pptx` | Office Open XML Presentation |
| `0x2000` | `8192` | `.ppt` | PowerPoint Binary Format |
| `0x4000` | `16384` | `.odp` | OpenDocument Presentation |
| `0x8000` | `32768` | `Editor.bin` | Internal Presentation Binary |
