export function validateGuestStage(output) {
  if(typeof output !== "string") throw new Error("INVALID_GUEST_STAGE");
  const directory=output.trim();
  if(!/^\/tmp\/appmage-app-sync-[a-zA-Z0-9]+$/u.test(directory)) throw new Error("INVALID_GUEST_STAGE");
  return directory;
}
