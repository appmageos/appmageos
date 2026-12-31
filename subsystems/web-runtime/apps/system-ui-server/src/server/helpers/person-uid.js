/** Whether a UID is a person's account: the ordinary range, or one homed numbered itself (cache_admin.py has the same two). */
export function isPersonUid(uid) {
  const value = Number(uid);
  return Number.isInteger(value) && ((value >= 1000 && value < 60000) || (value >= 60001 && value <= 60513));
}
