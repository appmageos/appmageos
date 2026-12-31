import { CONFLICT_POLICIES, EXTRACT_POLICIES } from "./FilesModel.js";

export const empty = { type: "object", additionalProperties: false };
export const pathSchema = { type: "string", maxLength: 4096 };
export const conflict = { type: "string", enum: CONFLICT_POLICIES };
export const extractConflict = { type: "string", enum: EXTRACT_POLICIES };

export const idSchema = { type: "string", maxLength: 110 };
