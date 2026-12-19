export const empty = {
  type: "object",
  additionalProperties: false
};

export const newTabSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    url: {
      type: "string",
      maxLength: 2048
    },
    // open it behind the tab in front, which stays as it is (a background helper's own tab)
    background: {
      type: "boolean"
    }
  }
};

export const tabIdSchema = {
  type: "object",
  additionalProperties: false,
  required: ["tabId"],
  properties: {
    tabId: {
      type: "string",
      maxLength: 64
    }
  }
};

export const optionalTabIdSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    tabId: {
      type: "string",
      maxLength: 64
    }
  }
};

export const bookmarkSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    tabId: { type: "string", maxLength: 64 },
    bookmarked: { type: "boolean" }
  }
};

export const navigateSchema = {
  type: "object",
  additionalProperties: false,
  required: ["url"],
  properties: {
    url: {
      type: "string",
      maxLength: 2048
    },
    tabId: {
      type: "string",
      maxLength: 64
    }
  }
};

export const reloadSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    tabId: {
      type: "string",
      maxLength: 64
    },
    bypassCache: {
      type: "boolean"
    }
  }
};

export const paginationSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    offset: {
      type: "integer",
      minimum: 0
    },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: 100
    }
  }
};

// Inside a page. An element is named by its ref from browser.page.read, or by the
// words on it (button text, link text, a field's label or placeholder).
export const pageReadSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    tabId: { type: "string", maxLength: 64 },
    query: { type: "string", maxLength: 200 },
    maxChars: { type: "integer", minimum: 200, maximum: 20000 }
  }
};

export const pageTargetSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    tabId: { type: "string", maxLength: 64 },
    ref: { type: "integer", minimum: 1, maximum: 1000 },
    text: { type: "string", maxLength: 200 }
  }
};

// The sign-in provider consent press, approved by the person each time. app and data
// are what the approval card shows; the page must name that app or nothing is pressed.
export const pageConsentSchema = {
  type: "object",
  additionalProperties: false,
  required: ["provider", "app"],
  properties: {
    tabId: { type: "string", maxLength: 64 },
    ref: { type: "integer", minimum: 1, maximum: 1000 },
    text: { type: "string", maxLength: 200 },
    provider: { type: "string", maxLength: 60 },
    app: { type: "string", maxLength: 60 },
    data: { type: "array", maxItems: 8, items: { type: "string", maxLength: 120 } }
  }
};

// ASSIST-browserform: several fields of a form in one step. Each names its field by ref or words;
// value is the text to type or the option to choose; checked ticks a box or picks a radio choice.
const pageFieldsSchema = {
  type: "array",
  maxItems: 30,
  items: {
    type: "object",
    additionalProperties: false,
    properties: {
      ref: { type: "integer", minimum: 1, maximum: 1000 },
      text: { type: "string", maxLength: 200 },
      value: { type: "string", maxLength: 4000 },
      checked: { type: "boolean" }
    }
  }
};
// The words of an agreement box the person agrees to by approving ("I agree that X may contact
// me"); never terms, conditions or a privacy policy, which they read and tick themselves.
const pageAgreeSchema = { type: "string", maxLength: 300 };

export const pageFillSchema = {
  type: "object",
  additionalProperties: false,
  required: ["fields"],
  properties: {
    tabId: { type: "string", maxLength: 64 },
    fields: pageFieldsSchema,
    agree: pageAgreeSchema
  }
};

export const pageSubmitSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    tabId: { type: "string", maxLength: 64 },
    ref: { type: "integer", minimum: 1, maximum: 1000 },
    text: { type: "string", maxLength: 200 },
    value: { type: "string", maxLength: 2000 },
    fields: pageFieldsSchema,
    agree: pageAgreeSchema
  }
};

export const pageTypeSchema = {
  type: "object",
  additionalProperties: false,
  required: ["value"],
  properties: {
    tabId: { type: "string", maxLength: 64 },
    ref: { type: "integer", minimum: 1, maximum: 1000 },
    text: { type: "string", maxLength: 200 },
    value: { type: "string", maxLength: 4000 }
  }
};

export const pageScrollSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    tabId: { type: "string", maxLength: 64 },
    to: { type: "string", enum: ["down", "up", "top", "bottom"] },
    text: { type: "string", maxLength: 200 }
  }
};
