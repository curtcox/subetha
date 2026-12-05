// Chat member keys (auth.ts chatMember): an account id, or `<account>:<credential>` for an AI
// client connected through devicebasedauth.org that is a member of its own.

/** The account that pays for a chat member: the part of its key before any ":". */
export function memberAccount(member: string): string {
  const i = member.indexOf(":");
  return i < 0 ? member : member.slice(0, i);
}
