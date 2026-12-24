// The one route between the gateway and a session for the account's own files (session/OwnFiles.js).
export const OWN_FILES_PATH = "/internal/own-files";
export const OWN_FILES_HEADER = "x-appmage-own-files";
/** Marks an identity of the gateway's own requests for that route. A symbol: no token or request can carry it. */
export const OWN_FILES = Symbol("own-files");
