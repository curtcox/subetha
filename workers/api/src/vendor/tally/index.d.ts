/** Types for @tally/client (see meter.js for the full documentation). */

export interface MeterStorage {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean | void>;
  list(options: { prefix: string }): Promise<Map<string, any>>;
}

export interface MeterPolicy {
  /** µ$ to ask for when the lease runs short. */
  leaseWant?: number;
  retry?: { baseMs?: number; maxMs?: number };
  settleCount?: number;
  settleAmount?: number;
  settleMaxAgeMs?: number;
}

export interface MeterOptions {
  service: string;
  ledger: { fetch: (request: Request) => Promise<Response>; key: string; origin?: string };
  storage: MeterStorage;
  policy?: MeterPolicy;
  now?: () => number;
  jitter?: (ms: number) => number;
}

export type Refusal = {
  ok: false;
  code: 'allowance_exhausted' | 'ledger_unavailable' | 'unknown_reservation' | 'lease_short';
  required_microdollars?: number;
  available_microdollars?: number;
};

export interface Reservation { ok: true; id: string; account: string; amount: number; duplicate?: boolean }

/** `flush_at`: when this account next needs `meter.flush` (now if due), or null. */
export type Charged = { ok: true; settle_due: boolean; flush_at: number | null };

export interface MeterState {
  leased_microdollars: number;
  consumed_microdollars: number;
  reserved_microdollars: number;
  settling_microdollars: number;
  remaining_microdollars: number;
  expires_at: number;
  withdrawal_pending: boolean;
  settle_due: boolean;
  flush_at: number | null;
  /** The user's hold for this service as tally last reported it, less unsettled use here. */
  allowance_microdollars: number;
}

/** Operations that never call tally; `storage` may be a storage transaction. */
export interface LocalMeter {
  authorize(account: string, priceMicrodollars: number): Promise<Charged | Refusal>;
  reserve(account: string, maxMicrodollars: number, options?: { id?: string }): Promise<Reservation | Refusal>;
  commit(reservation: Pick<Reservation, 'id' | 'account'>, actualMicrodollars: number): Promise<Charged | Refusal>;
  release(reservation: Pick<Reservation, 'id' | 'account'>): Promise<Charged | Refusal>;
  /** Gives back up to `amount` of unsettled consumption; what was already settled is the remainder. */
  refund(account: string, amountMicrodollars: number): Promise<{ ok: true; refunded_microdollars: number; remainder_microdollars: number }>;
  state(account: string): Promise<MeterState>;
}

export interface Meter extends LocalMeter {
  /** Re-reads the user's hold and lease from tally without asking for more. */
  refresh(account: string): Promise<({ ok: true } & MeterState) | Refusal>;
  /** Renews the lease if needed so `amount` is available; charges nothing. Outside transactions only. */
  ensure(account: string, amountMicrodollars: number): Promise<{ ok: true; remaining_microdollars: number } | Refusal>;
  flush(account?: string, options?: { all?: boolean }): Promise<{ sent: number; failed: number; next_at: number | null }>;
  nextFlushAt(): Promise<number | null>;
}

export function createMeter(options: MeterOptions): Meter;
export function localMeter(options: { storage: Pick<MeterStorage, 'get' | 'put'>; now?: () => number; policy?: MeterPolicy }): LocalMeter;
export function memoryStorage(): MeterStorage & { map: Map<string, unknown> };
