/**
 * Audience gate policies (spec/evaluation.md §3.8): do the gates a grant names meet what a site
 * requires for an action? Only devicebasedauth.org knows an account's gates, so this is decided
 * online: by the evaluator when it is given them, and by the account itself.
 */

/** The most separate requirements a policy's `all` may have, and the gate entries a grant may. */
export const POLICY_REQUIREMENTS = 3;
const REQUIREMENT_KEYS = new Set(['kinds', 'approvals', 'people', 'min_wait_s', 'others_only']);
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/** A number a gate has, or what a gate without one counts as. */
const count = (value, otherwise) => Number.isSafeInteger(value) ? value : otherwise;
const reaches = (wanted, has) => wanted === undefined || (Number.isSafeInteger(wanted) && has >= wanted);

/** Can this be read in full? One that cannot is met by nothing: skipping an unknown member would weaken it. */
const readable = requirement => isObject(requirement) && Array.isArray(requirement.kinds) && Object.keys(requirement).every(key => REQUIREMENT_KEYS.has(key)) &&
  (requirement.others_only === undefined || typeof requirement.others_only === 'boolean');

/** Does one gate, asked in `entry`, meet a requirement of a policy's `all`? An unreadable requirement is met by nothing. */
export function gateMeetsRequirement(gate, entry, wanted) {
  return readable(wanted) && typeof gate?.kind === 'string' && wanted.kinds.includes(gate.kind) &&
    reaches(wanted.approvals, count(gate.approvals, 1)) && reaches(wanted.people, count(gate.people, 0)) &&
    reaches(wanted.min_wait_s, Math.max(count(entry.min_wait_s, 0), count(gate.min_wait_s, 0))) &&
    (wanted.others_only !== true || gate.owner_votes === false);
}

/** Every gate of an entry must do, since any of them may be the one that answers. */
const entryMeets = (entry, wanted, gateOf) => entry.any.every(id => gateMeetsRequirement(gateOf(id), entry, wanted));

/** Could one gate answer both? Then they are one approval, whatever their number. */
const overlap = (a, b) => a.any.some(id => b.any.includes(id));

/** A separate entry for each requirement, trying every choice: the first that fits may be needed by a later one. */
function assign(requirements, entries, gateOf, used = []) {
  if (used.length === requirements.length) return used;
  for (const [i, entry] of entries.entries()) {
    if (used.some(j => overlap(entries[j], entry)) || !entryMeets(entry, requirements[used.length], gateOf)) continue;
    const found = assign(requirements, entries, gateOf, [...used, i]);
    if (found) return found;
  }
  return null;
}

/**
 * Hold gate entries against a policy that requires gates.
 * @param {Array<{ any: string[], min_wait_s?: number }> | null} entries the grant's gate entries
 * @param {{ kinds?: string[], all?: object[] }} policy
 * @param {(id: string) => ({ kind: string, approvals?: number, people?: number, min_wait_s?: number, owner_votes?: boolean } | undefined)} gateOf
 * @returns {{ met: number[] } | { unmet: number }} the entry that meets each requirement, or the
 *   first requirement that no entry is left to meet (0 for a policy without `all`)
 */
export function holdToGatePolicy(entries, policy, gateOf) {
  const known = id => id === 'owner' ? { kind: 'owner' } : gateOf(id);
  if (policy.all === undefined) {
    const accepted = id => { const kind = known(id)?.kind; return typeof kind === 'string' && (!Array.isArray(policy.kinds) || policy.kinds.includes(kind)); };
    const met = (entries || []).findIndex(entry => entry.any.every(accepted));
    return met < 0 ? { unmet: 0 } : { met: [met] };
  }
  const all = policy.all;
  if (!Array.isArray(all) || all.length < 1 || all.length > POLICY_REQUIREMENTS) return { unmet: 0 };
  for (let n = 1; n <= all.length; n += 1) if (!assign(all.slice(0, n), entries || [], known)) return { unmet: n - 1 };
  return { met: assign(all, entries || [], known) };
}

/** What a policy may ask of a gate, read from the gate as devicebasedauth.org stores and lists it. */
export function gateFact(gate) {
  if (!gate) return undefined;
  const { kind, n, min_people, min_wait_s, owner_votes, exclude_owner } = gate;
  if (kind === 'circle' || kind === 'identity') return { kind, approvals: n, people: min_people ?? 0, min_wait_s: min_wait_s ?? 0, owner_votes: owner_votes === true };
  return kind === 'group' ? { kind, approvals: n, owner_votes: exclude_owner !== true } : { kind };
}

/** The separate requirements of a policy that requires gates; the older form is a single one. */
export const policyRequirements = policy => policy.all ?? [policy.kinds ? { kinds: policy.kinds } : {}];
