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

export const bookmarkIdSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id"],
  properties: { id: { type: "string", maxLength: 128 } }
};

export const bookmarkUpdateSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id"],
  properties: {
    id: { type: "string", maxLength: 128 },
    title: { type: "string", maxLength: 512 },
    url: { type: "string", maxLength: 8192 },
    folder: { type: "string", maxLength: 256 }
  }
};

export const bookmarkFileSchema = {
  type: "object",
  additionalProperties: false,
  required: ["filePath"],
  properties: { filePath: { type: "string", maxLength: 4096 } }
};

export const savePageSchema = {
  type: "object",
  additionalProperties: false,
  required: ["filePath"],
  properties: { tabId: { type: "string", maxLength: 64 }, filePath: { type: "string", maxLength: 4096 } }
};

export const downloadSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id"],
  properties: { id: { type: "string", maxLength: 128 } }
};

export const downloadStartSchema = {
  type: "object",
  additionalProperties: false,
  required: ["url"],
  properties: { url: { type: "string", maxLength: 8192 } }
};

export const settingsSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    homepage: { type: "string", maxLength: 2048 },
    searchEngine: { type: "string", enum: ["google", "duckduckgo", "bing", "custom"] },
    searchEngineCustomUrl: { type: "string", maxLength: 2048 },
    downloadsDir: { type: "string", maxLength: 4096 },
    defaultZoom: { type: "number", minimum: 0.5, maximum: 2 },
    restoreTabsOnStartup: { type: "boolean" },
    trackingPreventionEnabled: { type: "boolean" },
    memorySaver: { type: "boolean" },
    discardIdleMinutes: { type: "integer", minimum: 1, maximum: 1440 }
  }
};

// percent: that size. change: one step in or out as Ctrl and + or - do, or back to 100 %.
export const zoomSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    tabId: { type: "string", maxLength: 64 },
    percent: { type: "integer", minimum: 50, maximum: 200 },
    change: { type: "string", enum: ["in", "out", "reset"] }
  }
};

export const historySearchSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    query: { type: "string", maxLength: 512 },
    offset: { type: "integer", minimum: 0, maximum: 5000 },
    limit: { type: "integer", minimum: 1, maximum: 100 }
  }
};

export const historyRemoveSchema = {
  type: "object",
  additionalProperties: false,
  required: ["url"],
  properties: { url: { type: "string", maxLength: 8192 } }
};

export const clearDataSchema = {
  type: "object",
  additionalProperties: false,
  required: ["types", "timeRange"],
  properties: {
    types: { type: "array", maxItems: 4, items: { type: "string", enum: ["history", "cookies", "cache", "storage"] } },
    timeRange: { type: "string", enum: ["hour", "day", "week", "all"] }
  }
};

export const reopenSchema = {
  type: "object",
  additionalProperties: false,
  properties: { what: { type: "string", enum: ["tab", "window"] } }
};

export const newWindowSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    private: { type: "boolean" },
    profileId: { type: "string", maxLength: 64 },
    url: { type: "string", maxLength: 2048 }
  }
};

export const profileCreateSchema = {
  type: "object",
  additionalProperties: false,
  required: ["name"],
  properties: { name: { type: "string", maxLength: 60 } }
};

export const tabMuteSchema = {
  type: "object",
  additionalProperties: false,
  required: ["muted"],
  properties: { tabId: { type: "string", maxLength: 64 }, muted: { type: "boolean" } }
};

export const tabKeepActiveSchema = {
  type: "object",
  additionalProperties: false,
  required: ["keepActive"],
  properties: { tabId: { type: "string", maxLength: 64 }, keepActive: { type: "boolean" } }
};

export const tabMoveSchema = {
  type: "object",
  additionalProperties: false,
  required: ["position"],
  properties: { tabId: { type: "string", maxLength: 64 }, position: { type: "integer", minimum: 1, maximum: 1000 } }
};

export const visibleSchema = {
  type: "object",
  additionalProperties: false,
  required: ["visible"],
  properties: { visible: { type: "boolean" } }
};

export const findSchema = {
  type: "object",
  additionalProperties: false,
  required: ["query"],
  properties: {
    tabId: { type: "string", maxLength: 64 },
    query: { type: "string", maxLength: 512 },
    direction: { type: "string", enum: ["next", "previous"] },
    matchCase: { type: "boolean" }
  }
};

export const pageEditSchema = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: { tabId: { type: "string", maxLength: 64 }, action: { type: "string", enum: ["undo", "redo", "cut", "copy", "select-all"] } }
};

export const copyImageSchema = {
  type: "object",
  additionalProperties: false,
  required: ["url"],
  properties: { tabId: { type: "string", maxLength: 64 }, url: { type: "string", maxLength: 8192 } }
};

export const enabledSchema = {
  type: "object",
  additionalProperties: false,
  required: ["enabled"],
  properties: { enabled: { type: "boolean" } }
};

export const siteSchema = {
  type: "object",
  additionalProperties: false,
  required: ["site"],
  properties: { site: { type: "string", maxLength: 2048 } }
};

export const optionalSiteSchema = {
  type: "object",
  additionalProperties: false,
  properties: { site: { type: "string", maxLength: 2048 } }
};

// Allow is not here: only the person gives a website the camera, the place and the like.
export const sitePermissionSchema = {
  type: "object",
  additionalProperties: false,
  required: ["site", "permission", "state"],
  properties: {
    site: { type: "string", maxLength: 2048 },
    permission: { type: "string", enum: ["camera", "microphone", "screen-share", "geolocation", "notifications", "clipboard", "pointer-lock"] },
    state: { type: "string", enum: ["ask", "block"] }
  }
};

export const spellCheckSchema = {
  type: "object",
  additionalProperties: false,
  required: ["enabled"],
  properties: { enabled: { type: "boolean" } }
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
