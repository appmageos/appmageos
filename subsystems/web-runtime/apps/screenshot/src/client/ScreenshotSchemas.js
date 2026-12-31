import { DOCUMENT_SCHEMA } from "@appmage/app-sdk";
import { CAPTURE_MODES, MEDIA_TYPES } from "./ScreenshotModel.js";

export const empty = {
  type: "object",
  additionalProperties: false
};

export const targetSchema = {
  type: "object",
  additionalProperties: false,
  required: ["requestId", "generation"],
  properties: {
    requestId: {
      type: "string",
      maxLength: 256
    },
    generation: {
      type: "integer",
      minimum: 1
    }
  }
};

export const modeSchema = {
  type: "object",
  additionalProperties: false,
  required: ["mode", "target"],
  properties: {
    mode: {
      type: "string",
      enum: CAPTURE_MODES
    },
    target: targetSchema
  }
};

export const mediaSchema = {
  type: "object",
  additionalProperties: false,
  required: ["mediaType", "target"],
  properties: {
    mediaType: {
      type: "string",
      enum: MEDIA_TYPES
    },
    target: targetSchema
  }
};

export const cursorSchema = {
  type: "object",
  additionalProperties: false,
  required: ["showCursor", "target"],
  properties: {
    showCursor: {
      type: "boolean"
    },
    target: targetSchema
  }
};

export const regionSchema = {
  type: "object",
  additionalProperties: false,
  required: ["x", "y", "width", "height", "target"],
  properties: {
    x: {
      type: "integer",
      minimum: 0,
      maximum: 1000000
    },
    y: {
      type: "integer",
      minimum: 0,
      maximum: 1000000
    },
    width: {
      type: "integer",
      minimum: 20,
      maximum: 1000000
    },
    height: {
      type: "integer",
      minimum: 20,
      maximum: 1000000
    },
    target: targetSchema
  }
};

/** The person's camera in a recording. */
const camera = {
  camera: { type: "boolean" },
  cameraName: { type: "string", maxLength: 128 },
  cameraCorner: { type: "string", enum: ["bottom-right", "bottom-left", "top-right", "top-left"] }
};
export const captureSchema = {
  type: "object",
  additionalProperties: false,
  required: ["target"],
  properties: {
    ...camera,
    target: targetSchema,
    type: {
      type: "string",
      enum: CAPTURE_MODES
    },
    windowId: {
      type: "integer"
    },
    region: {
      type: "object",
      additionalProperties: false,
      required: ["x", "y", "width", "height"],
      properties: {
        x: {
          type: "integer",
          minimum: -1000000,
          maximum: 1000000
        },
        y: {
          type: "integer",
          minimum: -1000000,
          maximum: 1000000
        },
        width: {
          type: "integer",
          minimum: 20,
          maximum: 1000000
        },
        height: {
          type: "integer",
          minimum: 20,
          maximum: 1000000
        },
        windowId: {
          type: "integer"
        }
      }
    },
    showCursor: {
      type: "boolean"
    },
    copyToClipboard: {
      type: "boolean"
    }
  }
};

export const selectWindowSchema = {
  type: "object",
  additionalProperties: false,
  required: ["windowId", "target"],
  properties: {
    windowId: {
      type: "integer"
    },
    target: targetSchema
  }
};

export const closeSchema = {
  type: "object",
  additionalProperties: false,
  required: ["target"],
  properties: {
    target: targetSchema
  }
};

// Timer, options, the file commands and the editor. Target-free: they act on the remembered settings,
// the last capture or the open editor, not on one overlay incarnation.
export const delaySchema = {
  type: "object",
  additionalProperties: false,
  required: ["seconds"],
  properties: { seconds: { type: "integer", minimum: 0, maximum: 10 } }
};

export const cameraSchema = { type: "object", additionalProperties: false, properties: camera };

export const optionsSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    showCursor: { type: "boolean" },
    recordCursor: { type: "boolean" },
    mic: { type: "boolean" },
    desktopAudio: { type: "boolean" },
    countdown: { type: "boolean" },
    frame: { type: "boolean" },
    camera: { type: "boolean", enum: [false] }
  }
};

export const capturePathSchema = {
  type: "object",
  additionalProperties: false,
  properties: { path: { type: "string", maxLength: 4096 } }
};

export const textReadSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    path: { type: "string", maxLength: 4096 },
    copy: { type: "boolean" }
  }
};

export const editOpenSchema = capturePathSchema;

export const markupSchema = {
  type: "object",
  additionalProperties: false,
  required: ["kind"],
  properties: {
    kind: { type: "string", enum: ["arrow", "box", "highlight", "text", "blur", "pixelate", "step", "pen", "crop"] },
    x: { type: "number", minimum: 0, maximum: 100000 },
    y: { type: "number", minimum: 0, maximum: 100000 },
    x2: { type: "number", minimum: 0, maximum: 100000 },
    y2: { type: "number", minimum: 0, maximum: 100000 },
    width: { type: "number", minimum: 0, maximum: 100000 },
    height: { type: "number", minimum: 0, maximum: 100000 },
    text: { type: "string", maxLength: 2000 },
    color: { type: "string" },
    points: { type: "array", maxItems: 5000, items: { type: "array", maxItems: 2, items: { type: "number" } } }
  }
};

export const editSaveSchema = {
  type: "object",
  additionalProperties: false,
  properties: { asCopy: { type: "boolean" } }
};

export const editCloseSchema = {
  type: "object",
  additionalProperties: false,
  properties: { discardChanges: { type: "boolean" }, document: DOCUMENT_SCHEMA }
};
