/** Why a method stays closed to the Assistant (`agent: false, closed: "question"`). Everything else is open or asks a person. */
export const CLOSED_FOR = Object.freeze({
  question: "the answer to a question that was put to the person",
  secret: "a secret's value, which the Assistant never has",
  inner: "a step of our own pages; no ability is missing",
});
