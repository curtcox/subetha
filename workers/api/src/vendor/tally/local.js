/**
 * The meter's local half: the lease state a service keeps in its own storage, and the operations
 * that change it without calling tally. `createMeter` builds on these. A service whose money code
 * runs inside a storage transaction uses `localMeter` with that transaction, so the charge lands
 * in the same commit as the action's own state:
 *
 *   const local = localMeter({ storage: tx });
 *   const r = await local.reserve(acct, max, { id });   // { ok: false, code: 'lease_short' } if short
 *   ...
 *   await local.commit(r, actual);
 *
 * A local meter never calls tally, so it never waits on the network inside a transaction. When it
 * answers `lease_short`, the caller leaves the transaction, calls `meter.ensure(acct, required)`
 * (which may renew the lease) and tries again.
 */

export const STATE = 'tally:a:';
export const PENDING = 'tally:s:';

export const DEFAULT_POLICY = Object.freeze({
  leaseWant: 50_000, // µ$ to ask for when the lease runs short (5¢)
  // Settlements are retried until tally answers (they are never dropped), with capped backoff.
  retry: Object.freeze({ baseMs: 200, maxMs: 15 * 60_000 }),
  // Used until tally sends the service's own settings with the first lease.
  settleCount: 1000, settleAmount: 10_000, settleMaxAgeMs: 24 * 3600_000
});

const EMPTY = Object.freeze({ allowance: 0, leased: 0, expires_at: 0, withdrawal_pending: false, consumed: 0, count: 0, since: 0, reserved: 0, reservations: {}, inflight: 0, policy: null });

export const isMicro = v => Number.isSafeInteger(v) && v >= 0;
export const randomId = () => [...crypto.getRandomValues(new Uint8Array(12))].map(b => b.toString(16).padStart(2, '0')).join('');

export function checkAmount(amount, name) {
  if (!isMicro(amount)) throw new TypeError(`${name} must be a non-negative integer number of micro-dollars`);
}

/** Merges a partial policy over the defaults. */
export function resolvePolicy(policy = {}) {
  return { ...DEFAULT_POLICY, ...policy, retry: { ...DEFAULT_POLICY.retry, ...(policy.retry ?? {}) } };
}

/**
 * Pure helpers over one account's lease state, for a policy and a clock.
 * @param {ReturnType<typeof resolvePolicy>} opts
 * @param {() => number} now
 */
export function leaseRules(opts, now) {
  const settings = s => ({
    count: s.policy?.settle_count ?? opts.settleCount,
    amount: s.policy?.settle_amount_microdollars ?? opts.settleAmount,
    age: s.policy?.settle_max_age_ms ?? opts.settleMaxAgeMs
  });
  const rules = {
    load: async (store, acct) => ({ ...EMPTY, reservations: {}, ...((await store.get(STATE + acct)) ?? {}) }),
    save: (store, acct, s) => store.put(STATE + acct, s),
    available: s => (now() < s.expires_at ? s.leased - s.consumed - s.reserved - s.inflight : 0),
    settings,
    due: s => s.withdrawal_pending || (s.count > 0 && (s.count >= settings(s).count || s.consumed >= settings(s).amount || now() - s.since >= settings(s).age)),
    /** When this account next needs a flush: now if due, else when its oldest consumption ages out. */
    flushAt: s => (rules.due(s) ? now() : s.count > 0 ? s.since + settings(s).age : null)
  };
  return rules;
}

/**
 * Local operations on `storage`, which may be a storage transaction. None of them calls tally.
 * @param {object} options
 * @param {{ get: Function, put: Function }} options.storage
 * @param {() => number} [options.now]
 * @param {object} [options.policy] the same policy given to `createMeter`
 */
export function localMeter({ storage, now = () => Date.now(), policy = {} }) {
  if (!storage) throw new Error('localMeter needs storage');
  const rules = leaseRules(resolvePolicy(policy), now);
  const short = (s, amount) => ({ ok: false, code: 'lease_short', required_microdollars: amount, available_microdollars: Math.max(rules.available(s), 0) });
  const fresh = s => !s.withdrawal_pending;

  const local = {
    /** Charges one action of `price` µ$ if the lease covers it. */
    async authorize(acct, price) {
      checkAmount(price, 'price');
      const s = await rules.load(storage, acct);
      if (!fresh(s) || rules.available(s) < price) return short(s, price);
      if (price === 0) return { ok: true, settle_due: rules.due(s), flush_at: rules.flushAt(s) };
      const next = { ...s, consumed: s.consumed + price, count: s.count + 1, since: s.since || now() };
      await rules.save(storage, acct, next);
      return { ok: true, settle_due: rules.due(next), flush_at: rules.flushAt(next) };
    },

    /**
     * Holds up to `max` µ$. Give `id` to make it idempotent: the same id returns the reservation
     * already held (with `duplicate: true`) and holds nothing more.
     */
    async reserve(acct, max, { id } = {}) {
      checkAmount(max, 'max');
      const s = await rules.load(storage, acct);
      if (id !== undefined && s.reservations[id] !== undefined) return { ok: true, id, account: acct, amount: s.reservations[id], duplicate: true };
      if (!fresh(s) || rules.available(s) < max) return short(s, max);
      const rid = id ?? randomId();
      await rules.save(storage, acct, { ...s, reserved: s.reserved + max, reservations: { ...s.reservations, [rid]: max } });
      return { ok: true, id: rid, account: acct, amount: max };
    },

    /** Charges `actual` (at most the reserved amount) and frees the rest. */
    async commit(reservation, actual) {
      checkAmount(actual, 'actual');
      const acct = reservation.account;
      const s = await rules.load(storage, acct);
      const held = s.reservations[reservation.id];
      if (held === undefined) return { ok: false, code: 'unknown_reservation' };
      if (actual > held) throw new RangeError('commit cannot exceed the reserved amount');
      const { [reservation.id]: _, ...rest } = s.reservations;
      const next = { ...s, reserved: s.reserved - held, reservations: rest, consumed: s.consumed + actual, count: s.count + (actual > 0 ? 1 : 0), since: actual > 0 ? (s.since || now()) : s.since };
      await rules.save(storage, acct, next);
      return { ok: true, settle_due: rules.due(next), flush_at: rules.flushAt(next) };
    },

    /** Frees a reservation without charging anything. */
    release(reservation) { return local.commit(reservation, 0); },

    /**
     * Gives back up to `amount` µ$ of what this service consumed for `acct` and has not settled
     * yet (an action undone after it was charged). It never touches tally: what was already
     * settled is in the service's revenue, so `remainder_microdollars` is the part the caller
     * must return another way (tally's service credit).
     */
    async refund(acct, amount) {
      checkAmount(amount, 'amount');
      const s = await rules.load(storage, acct);
      const refunded = Math.min(amount, s.consumed);
      if (refunded > 0) {
        const consumed = s.consumed - refunded;
        await rules.save(storage, acct, { ...s, consumed, ...(consumed === 0 ? { count: 0, since: 0 } : {}) });
      }
      return { ok: true, refunded_microdollars: refunded, remainder_microdollars: amount - refunded };
    },

    /** Local view: what is leased, consumed, reserved and settling, and what remains. */
    async state(acct) {
      const s = await rules.load(storage, acct);
      return {
        leased_microdollars: s.leased, consumed_microdollars: s.consumed, reserved_microdollars: s.reserved, settling_microdollars: s.inflight,
        remaining_microdollars: Math.max(rules.available(s), 0), expires_at: s.expires_at, withdrawal_pending: s.withdrawal_pending,
        // The user's whole hold for this service as tally last reported it, less what is consumed
        // here and not yet settled: what to show as the user's allowance, not what may be spent.
        allowance_microdollars: Math.max(s.allowance - s.consumed - s.inflight - s.reserved, 0),
        settle_due: rules.due(s), flush_at: rules.flushAt(s)
      };
    }
  };
  return local;
}
