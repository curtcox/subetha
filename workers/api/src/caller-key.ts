// Who did something: an account id, or `<account>:<credential>` for an AI client or bot that is
// told apart from the account it works for.

/** The account that pays: the part of a caller's key before any ":". */
export function accountOfKey(key: string): string {
  const i = key.indexOf(":");
  return i < 0 ? key : key.slice(0, i);
}
