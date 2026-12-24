// An account's session answering for its own files, in this process: the real route behind the real gateway side.
import { AccountFiles } from "../../src/gateway/AccountFiles.js";
import { forwardHeaders } from "../../src/gateway/SessionRouter.js";
import { OwnFiles } from "../../src/session/OwnFiles.js";

export function sessionAnswering(ownFiles) {
  return (request, _socket, identity) => ownFiles.handle(new Request(request, { headers: forwardHeaders(request, identity) }));
}

export function localAccountFiles(options) {
  return new AccountFiles({ proxy: sessionAnswering(new OwnFiles(options)) });
}
