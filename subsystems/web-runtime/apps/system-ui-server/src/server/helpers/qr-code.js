// The QR encoder lives with the client (src/client/components/qr-code.js) so the recovery key
// screen can draw one without a server round trip; the server uses the same code.
export * from "../../client/components/qr-code.js";
