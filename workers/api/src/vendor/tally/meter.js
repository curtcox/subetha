/**
 * @tally/client: the meter each first-party service vendors (unmodified) into src/vendor/tally/.
 *
 * A service meters actions locally against a lease tally granted on the user's hold for that
 * service. One local storage write per action, and no ledger call per action. It settles in
 * batches, once a count, an amount or an age is reached, and fails closed: if the lease cannot
 * cover an action and tally cannot be reached, or the user's hold cannot cover it, the action is
 * refused. The service is never owed money, because it never consumes more than it was leased.
 *
 * Money is integer micro-dollars only. Storage is the service's own Durable Object storage (or
 * anything with async `get`, `put`, `delete` and `list({ prefix })`).
 */

import { PENDING, STATE, checkAmount, isMicro, leaseRules, localMeter, randomId, resolvePolicy } from './local.js';

/**
 * Creates a meter.
 * @param {object} options
 * @param {string} options.service the service id (tally checks it against the key)
 * @param {{ fetch: (request: Request) => Promise<Response>, key: string, origin?: string }} options.ledger
 *   tally over a service binding (`env.TALLY.fetch`) or HTTPS, with the service's key
 * @param {{ get: Function, put: Function, delete: Function, list: Function }} options.storage
 * @param {Partial<typeof DEFAULT_POLICY>} [options.policy]
 * @param {() => number} [options.now] clock in ms (tests)
 * @param {(ms: number) => number} [options.jitter] backoff jitter (tests)
 */
export function createMeter({ service, ledger, storage, policy = {}, now = () => Date.now(), jitter = ms => Math.floor(Math.random() * ms) }) {
  if (!service || !ledger?.fetch || !ledger?.key || !storage) throw new Error('createMeter needs service, ledger { fetch, key } and storage');
  const opts = resolvePolicy(policy);
  const rules = leaseRules(opts, now);
  const local = localMeter({ storage, now, policy });
  const origin = ledger.origin ?? 'https://tally.devicebasedauth.org';
  const locks = new Map();

  /** Runs `fn` alone for `acct`: a ledger round trip lets other requests in, so state changes queue. */
  function locked(acct, fn) {
    const previous = locks.get(acct) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(() => {}, () => {});
    locks.set(acct, tail);
    tail.then(() => { if (locks.get(acct) === tail) locks.delete(acct); });
    return run;
  }

  /** Runs `fn` holding every account's lock, taken in sorted order so two callers never deadlock. */
  function lockedAll(accts, fn) {
    const [first, ...rest] = [...new Set(accts)].sort();
    return first === undefined ? fn() : locked(first, () => lockedAll(rest, fn));
  }

  const load = acct => rules.load(storage, acct);
  const save = (acct, s) => rules.save(storage, acct, s);
  const { available, due } = rules;

  async function call(path, body, idempotencyKey) {
    const headers = { Authorization: `Service ${ledger.key}`, 'Content-Type': 'application/json' };
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    let res;
    try { res = await ledger.fetch(new Request(`${origin}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })); } catch { return { ok: false, status: 0, body: null }; }
    let parsed = null;
    try { parsed = await res.json(); } catch { /* treated as unavailable */ }
    return { ok: res.ok && parsed !== null, status: res.status, body: parsed };
  }

  const unchanged = (a, b) => a.leased === b.leased && a.allowance === b.allowance && a.withdrawal_pending === b.withdrawal_pending &&
    JSON.stringify(a.policy) === JSON.stringify(b.policy) && a.expires_at > now() && a.expires_at <= b.expires_at;

  function applyView(s, view) {
    if (!view || !isMicro(view.leased_microdollars)) return s;
    return { ...s, allowance: isMicro(view.held_microdollars) ? view.held_microdollars : s.allowance, leased: view.leased_microdollars, expires_at: view.lease_expires_at ?? 0, withdrawal_pending: !!view.withdrawal_pending, policy: view.policy ?? s.policy };
  }

  /**
   * Turns unsettled consumption into a pending settlement, stored before any attempt so a retry
   * reuses its id. Returns the pending record or null.
   */
  async function stage(acct, s, leaseWant = 0) {
    // Acknowledge a withdrawal only with no action still running on a reservation.
    const ack = s.withdrawal_pending && s.reserved === 0;
    if (s.consumed === 0 && !ack) return { s, pending: null };
    const pending = { id: `${service}-${randomId()}`, account: acct, amount: s.consumed, ack, lease_want: ack ? 0 : leaseWant, attempts: 0, next_at: 0 };
    const next = { ...s, consumed: 0, count: 0, since: 0, inflight: s.inflight + pending.amount };
    await storage.put(PENDING + pending.id, pending);
    await save(acct, next);
    return { s: next, pending };
  }

  /**
   * Sends pending settlements (one batch), updating each account from its result. The caller
   * holds the lock of every account in the batch from before the request until the results are
   * applied: tally's answer already counts the settlement, so a view read in between (refresh, a
   * lease renewal) would subtract it again while it is still in `inflight`.
   */
  async function send(pendings) {
    if (!pendings.length) return { sent: 0, failed: 0 };
    // Renewal intent is part of the idempotent item, so a retry after restart must preserve it.
    // Records from older clients did not store it; their ordinary flushes requested no renewal.
    const items = pendings.map(p => ({ settlement_id: p.id, account: p.account, amount_microdollars: p.amount, ack_withdrawal: p.ack, lease_want_microdollars: p.lease_want ?? 0 }));
    const r = await call('/v1/service/settlements', { items });
    const results = new Map((r.ok && Array.isArray(r.body?.results) ? r.body.results : []).map((x, i) => [items[i].settlement_id, x]));
    let failed = 0;
    for (const p of pendings) {
      const result = results.get(p.id);
      const settled = result && isMicro(result.accepted_microdollars);
      // A refusal for this item (not a transport failure) is final: tally answered and kept nothing.
      const refused = result && !settled && result.status >= 400 && result.status < 500;
      if (!settled && !refused) {
        failed++;
        const attempts = p.attempts + 1;
        const wait = Math.min(opts.retry.maxMs, opts.retry.baseMs * 2 ** Math.min(attempts, 20));
        await storage.put(PENDING + p.id, { ...p, attempts, next_at: now() + wait + jitter(wait) });
        continue;
      }
      await applyResult(p, settled ? result : null);
    }
    return { sent: pendings.length - failed, failed };
  }

  /** Applies one settlement's answer (`result`, or null if refused) once. Caller holds the lock. */
  async function applyResult(p, result) {
    // Another flush may have finished this settlement already.
    if (!(await storage.get(PENDING + p.id))) return;
    let s = await load(p.account);
    s = { ...s, inflight: Math.max(s.inflight - p.amount, 0) };
    if (result) s = applyView(s, result);
    if (p.ack) s = { ...s, withdrawal_pending: result ? !!result.withdrawal_pending : s.withdrawal_pending };
    await save(p.account, s);
    await storage.delete(PENDING + p.id);
  }

  /** Sends a batch holding its accounts' locks, skipping settlements another call finished meanwhile. */
  function sendLocked(batch) {
    return lockedAll(batch.map(p => p.account), async () => {
      const live = (await Promise.all(batch.map(p => storage.get(PENDING + p.id)))).filter(Boolean);
      return send(live);
    });
  }

  /**
   * Syncs one user's lease, settling what is unsettled first: one settlement both pays for what
   * was consumed and renews the lease. A separate lease call follows only if that was not enough
   * (for example after acknowledging a withdrawal) or the settlement could not be sent. Caller
   * holds the lock.
   */
  async function sync(acct, want, need) {
    // At most two settlements: what was consumed, then (if that revealed a waiting withdrawal)
    // the acknowledgement, so the withdrawal runs in this same sync.
    for (let round = 0; round < 2; round++) {
      const staged = await stage(acct, await load(acct), want);
      if (!staged.pending) break;
      await send([staged.pending]);
      const s = await load(acct);
      if (s.inflight > 0) break; // tally unreachable: the lease call below decides
      if (!s.withdrawal_pending && available(s) >= need) return s;
      if (!s.withdrawal_pending || s.reserved > 0) break;
    }
    const r = await call('/v1/service/leases', { account: acct, want_microdollars: want }, `lease-${randomId()}`);
    if (!r.ok) return null;
    const before = await load(acct);
    const s = applyView(before, r.body);
    // A renewal that changes nothing but a later expiry is not written: a refused action stays
    // write-free, and the stored (earlier) expiry only errs towards renewing sooner.
    if (!unchanged(before, s)) await save(acct, s);
    return s;
  }

  /** Makes sure `amount` is available for `acct`, syncing with tally if needed. Caller holds the lock. */
  async function ensure(acct, amount) {
    let s = await load(acct);
    if (available(s) >= amount && !s.withdrawal_pending) return { ok: true, s };
    const want = Math.max(s.leased - s.inflight, 0) + Math.max(amount, opts.leaseWant);
    const synced = await sync(acct, want, amount);
    if (!synced) return { ok: false, code: 'ledger_unavailable', required_microdollars: amount };
    s = synced;
    if (available(s) >= amount) return { ok: true, s };
    return { ok: false, code: 'allowance_exhausted', required_microdollars: amount, available_microdollars: Math.max(available(s), 0) };
  }


  return {
    /**
     * Charges one action of `price` µ$ to `acct`. `{ ok: true, settle_due }` means serve it;
     * `{ ok: false, code, required_microdollars }` means do not (answer 402 or 503).
     */
    async authorize(acct, price) {
      checkAmount(price, 'price');
      return locked(acct, async () => {
        const got = await ensure(acct, price);
        return got.ok ? local.authorize(acct, price) : got;
      });
    },

    /** Holds up to `max` µ$ for an action whose cost is known only afterwards (`id` as in `localMeter`). */
    async reserve(acct, max, options) {
      checkAmount(max, 'max');
      return locked(acct, async () => {
        // A replay is an existing hold, not new spending: it also works offline or after expiry.
        const s = await load(acct);
        if (options?.id !== undefined && s.reservations[options.id] !== undefined) return local.reserve(acct, max, options);
        const got = await ensure(acct, max);
        return got.ok ? local.reserve(acct, max, options) : got;
      });
    },

    /** Charges `actual` (at most the reserved amount) and frees the rest. */
    commit(reservation, actual) {
      checkAmount(actual, 'actual');
      return locked(reservation.account, () => local.commit(reservation, actual));
    },

    /** Frees a reservation without charging anything. */
    release(reservation) { return this.commit(reservation, 0); },

    /** Gives back unsettled consumption (see `localMeter`); the remainder is the caller's to return. */
    refund(acct, amount) {
      checkAmount(amount, 'amount');
      return locked(acct, () => local.refund(acct, amount));
    },

    /** Local view: what is leased, consumed, reserved and settling, and what remains. */
    state(acct) { return local.state(acct); },

    /**
     * Re-reads `acct`'s hold and lease from tally without asking for more (for example after the
     * user added money). Returns the local state, or a refusal if tally cannot be reached.
     */
    async refresh(acct) {
      return locked(acct, async () => {
        const r = await call('/v1/service/leases', { account: acct, want_microdollars: 0 }, `lease-${randomId()}`);
        if (!r.ok) return { ok: false, code: 'ledger_unavailable', required_microdollars: 0 };
        await save(acct, applyView(await load(acct), r.body));
        return { ok: true, ...(await local.state(acct)) };
      });
    },

    /**
     * Makes sure `amount` µ$ is available to `acct`, renewing the lease from tally if needed, and
     * charges nothing. Call it outside any storage transaction after a local meter answered
     * `lease_short`, then retry the transaction. Returns `{ ok: true }` or a refusal.
     */
    async ensure(acct, amount) {
      checkAmount(amount, 'amount');
      return locked(acct, async () => {
        const got = await ensure(acct, amount);
        return got.ok ? { ok: true, remaining_microdollars: Math.max(available(got.s), 0) } : got;
      });
    },

    /**
     * Settles what is due (or, with `{ all: true }` or an account, everything unsettled) and
     * retries earlier settlements whose backoff has passed. Call it from the DO alarm. Returns
     * `{ sent, failed, next_at }`, where `next_at` is when to call again (or null).
     */
    async flush(acct, { all = false } = {}) {
      const accounts = acct ? [acct] : [...(await storage.list({ prefix: STATE })).keys()].map(k => k.slice(STATE.length));
      for (const a of accounts) {
        await locked(a, async () => {
          const s = await load(a);
          if (acct || all || due(s)) await stage(a, s);
        });
      }
      const pendings = [...(await storage.list({ prefix: PENDING })).values()]
        .filter(p => (!acct || p.account === acct) && p.next_at <= now());
      let sent = 0; let failed = 0;
      for (let i = 0; i < pendings.length; i += 500) {
        const r = await sendLocked(pendings.slice(i, i + 500));
        sent += r.sent; failed += r.failed;
      }
      return { sent, failed, next_at: await this.nextFlushAt() };
    },

    /** When the next flush is needed: a retry's backoff, or the oldest unsettled consumption's age limit. */
    async nextFlushAt() {
      let next = null;
      const at = t => { next = next === null ? t : Math.min(next, t); };
      for (const p of (await storage.list({ prefix: PENDING })).values()) at(p.next_at);
      for (const s of (await storage.list({ prefix: STATE })).values()) {
        const t = rules.flushAt({ ...s, reservations: s.reservations ?? {} });
        if (t !== null) at(t);
      }
      return next;
    }
  };
}
