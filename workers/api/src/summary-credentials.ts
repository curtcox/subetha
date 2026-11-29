import { ApiError } from "./errors.ts";
/** Bound the per-credential portion of a joined account summary. */
export function summaryCredentialIds(value: string | null | undefined) {
  if (value === null || value === undefined) return [];
  const ids = typeof value === 'string' ? value.split(',') : value;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 32 || !ids.every(id => typeof id === 'string' && /^crd_[A-Za-z0-9_-]{1,100}$/.test(id)) || new Set(ids).size !== ids.length) throw new ApiError("bad_request", "credentials must list 1–32 distinct credential IDs");
  return ids;
}
