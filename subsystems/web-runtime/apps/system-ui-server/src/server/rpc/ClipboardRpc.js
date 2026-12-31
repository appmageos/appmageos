// The clipboard and its history, for the Assistant and apps (ClipboardService).
import { forAnApp } from "../permissions/ApprovedPlaces.js";
import { handedOn } from "../helpers/open-places.js";
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

const id = z.string().regex(/^\d+$/u, "a history id from ClipboardRpc.history").max(20);

export default class ClipboardRpc extends BaseRpc {
  // Every app copies and pastes; who may call a method is its `permission`.
  static agentScope = "global";

  async service() {
    return this.appServer.getService("ClipboardService");
  }

  @rpcMethod({ permission: "clipboard.read", risk: "read", everyday: true,
    description: "What is on the clipboard now: its text (up to 20,000 characters), a copied picture saved as a file (path), or copied files (paths; cut: true when they are to be moved). filesOnly: true gives only copied files, up to 5000, and never saves a picture. A password manager's secret is never read (CLIPBOARD_SECRET).",
    intents: ["what's on my clipboard", "what is on the clipboard right now", "the last thing I copied", "read the clipboard", "paste what I copied", "use what I copied", "what did I just copy"],
    schema: z.object({ filesOnly: z.boolean().optional() }).optional()
  })
  async read({ filesOnly = false } = {}) {
    return (await this.service()).read({ filesOnly });
  }

  @rpcMethod({ returns: "own", destinations: { text: "none", html: "none" }, paths: { imagePath: "read", "filePaths[]": "read-tree, write-tree if cut" }, permission: "clipboard.write", risk: "local-write", everyday: true, verifies: true,
    description: "Copy something to the clipboard, ready to paste anywhere: text, html (rich text), imagePath (a picture file, pasted as the picture) or filePaths (files, pasted in Files, a mail, another program or an upload box; cut: true moves them there instead); secret: true marks text as a password so clipboard history never keeps it. Any text the person gives is copied exactly as given, real or made up (an address, a quote, a code). Only when they ask to copy: \"give me / what's her number\" is answered by saying it. Reads it back to confirm.",
    intents: ["copy this to the clipboard", "copy that", "put it on my clipboard", "copy the picture", "copy the file so I can paste it", "copy the link", "copy the number", "copy this text", "copy the address", "can you copy this for me", "copy these words", "copy the email address from the file", "copy her phone number from the note"],
    example: { text: "Meeting moved to 3 pm" },
    schema: z.object({
      text: z.string().max(1000000).optional(),
      html: z.string().max(1000000).optional(),
      imagePath: z.string().max(4096).optional(),
      filePaths: z.array(z.string().max(4096)).max(5000).optional(),
      cut: z.boolean().optional(),
      secret: z.boolean().optional()
    }).refine((a) => [a.text, a.html, a.imagePath, a.filePaths].some((v) => v !== undefined), "Give text, html, imagePath or filePaths.")
  })
  async write(params) {
    // The app was allowed to read these files; pasting cut files would remove them from their place.
    if (params.cut && forAnApp()) return { ok: false, code: "CUT_NOT_ALLOWED", error: "An installed app can copy files, not cut them." };
    const filePaths = params.filePaths && await Promise.all(params.filePaths.map(handedOn));
    return (await this.service()).write({ ...params, ...(filePaths ? { filePaths } : {}) });
  }

  @rpcMethod({ returns: "own", permission: "system-only", risk: "local-write", everyday: true, check: "ClipboardRpc.read",
    description: "Empty the clipboard now, so nothing pastes. Earlier copies stay listed (ClipboardRpc.forget removes those).",
    intents: ["clear the clipboard", "empty my clipboard"],
    schema: z.object({}).optional()
  })
  async clear() {
    return (await this.service()).clear();
  }

  @rpcMethod({ private: "clipboard", permission: "system-only", risk: "read", everyday: true,
    description: "Clipboard history, newest first: id and a short preview of each thing copied (pictures show as binary data). query filters by text. Secrets from password managers are never kept.",
    intents: ["show my clipboard history", "what have I copied", "the link I copied before", "find something I copied earlier", "what was that thing I copied", "things I copied today"],
    example: { query: "http", limit: 10 },
    schema: z.object({ query: z.string().max(200).optional(), limit: z.number().int().min(1).max(100).optional() }).optional()
  })
  async history(params = {}) {
    return (await this.service()).history(params || {});
  }

  @rpcMethod({ permission: "clipboard.read", risk: "read",
    description: "One clipboard history entry in full, by id (from history): its text, or a picture saved as a file.",
    example: { id: "12" },
    schema: z.object({ id })
  })
  async get({ id: entry }) {
    return (await this.service()).get({ id: entry });
  }

  @rpcMethod({ returns: "own", permission: "system-only", risk: "local-write", everyday: true, verifies: true,
    description: "Copy a clipboard history entry again (by id, from history), so it is what pastes now.",
    intents: ["use that one again", "put the earlier one back on the clipboard", "paste the thing I copied before"],
    example: { id: "12" },
    schema: z.object({ id })
  })
  async restore({ id: entry }) {
    return (await this.service()).restore({ id: entry });
  }

  @rpcMethod({ permission: "system-only", risk: "destructive", check: "ClipboardRpc.history",
    description: "Remove from clipboard history: one entry (id), every entry whose text has query, or everything (all: true).",
    intents: ["forget what I copied", "delete it from clipboard history", "wipe my clipboard history", "clear my clipboard history", "erase everything I copied"],
    example: { query: "password" },
    schema: z.object({ id: id.optional(), query: z.string().min(1).max(200).optional(), all: z.boolean().optional() })
      .refine((a) => a.id || a.query || a.all, "Give id, query or all: true.")
  })
  async forget(params) {
    return (await this.service()).forget(params);
  }
}
