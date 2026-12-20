/**
 * Who may issue credentials naming an audience (todo/device_principals.md DP1). An audience's
 * `grantable_by` is absent or "any" (any account, for its own devices: the default), "owner" (only
 * the account that owns the audience), or a list of account ids (those and the owner).
 *
 * Shared by devicebasedauth.org (issuance, renewal, online decisions) and verifiers, so both read
 * the setting the same way.
 */

/** An account id, as a credential's `acct` claim carries it (spec/credential.md §3). */
export const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** How many accounts a `grantable_by` list may name, besides the owner. */
export const GRANTOR_LIMIT = 20;

/**
 * The accounts an audience record lets issue credentials for it, or null when any account may.
 * `record` is the audience's public record ({ owner, grantable_by }).
 */
export function grantorAccounts(record) {
  const setting = record?.grantable_by;
  if (setting === undefined || setting === null || setting === 'any') return null;
  if (setting === 'owner') return [record.owner];
  if (Array.isArray(setting)) return [...new Set([record.owner, ...setting])];
  return [record.owner]; // an unreadable setting fails closed to the strictest one
}

/** Does this audience accept credentials issued by `account`? */
export function acceptsGrantor(record, account) {
  const accounts = grantorAccounts(record);
  return accounts === null || accounts.includes(account);
}
