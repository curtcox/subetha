// TopicDO operations for connection rent: billing open connections and closing revoked ones.
import { accountStub } from "../account.ts";
import type { TopicDO } from "../topic.ts";
import { ALARM_MS, RENT_FLUSH_MICROS, type RentToken, type WsAttachment } from "./model.ts";
import * as money from "./money.ts";
import * as subscribe from "./subscribe.ts";

// Every open connection owes connection_hour from when it opened (its attachment's `since`) or was
// last billed (`rent_at`). Billing writes about a dozen rows, so it waits until a topic's connections
// owe RENT_FLUSH_MICROS together: ten connection-hours, the most an owner with no balance can run up
// unpaid. What a closing connection owes joins the topic's nano-dollar debt, paid with its next spend.
function rentOwed(tdo: TopicDO, ws: WebSocket, now: number, billedAt = tdo.kv.get<number>("rent_at") ?? 0): number {
  const since = (ws.deserializeAttachment() as WsAttachment | null)?.since ?? now;
  return Math.max(0, now - Math.max(since, billedAt));
}

/** When the open connections will owe enough to bill (Infinity with none open), at least a minute away. */
export function rentDueAt(tdo: TopicDO, now: number): number {
  const all = tdo.ctx.getWebSockets();
  if (!all.length) return Infinity;
  const billedAt = tdo.kv.get<number>("rent_at") ?? 0;
  const owed = tdo.rentNanosOf(all.reduce((n, ws) => n + rentOwed(tdo, ws, now, billedAt), 0));
  const perMs = tdo.rentNanosOf(all.length * 3_600_000) / 3_600_000;
  return now + Math.max(ALARM_MS, Math.ceil((RENT_FLUSH_MICROS * 1000 - owed) / perMs) + 1);
}

/** Bills the open connections if they owe enough (or `all`); returns when to look again. */
export async function billRent(tdo: TopicDO, now: number, all = false): Promise<number> {
  const open = tdo.ctx.getWebSockets();
  if (!open.length) return Infinity;
  const billedAt = tdo.kv.get<number>("rent_at") ?? 0;
  const owed = open.map((ws) => ({ ms: rentOwed(tdo, ws, now, billedAt), token: (ws.deserializeAttachment() as WsAttachment | null)?.rentToken }));
  const nanos = tdo.rentNanosOf(owed.reduce((n, o) => n + o.ms, 0));
  if (nanos >= RENT_FLUSH_MICROS * 1000 || all) {
    tdo.kv.put("rent_at", now); // before paying: a connection closing meanwhile owes only what comes after
    const paid = await money.spendOwner(tdo, 0, nanos, undefined, 0, true);
    if (paid !== "ok") subscribe.closeAll(tdo, paid === "paused" ? 4403 : 4402, paid === "paused" ? "account paused" : "topic owner's balance is empty");
    else await capConnectionRent(tdo, owed);
  }
  return rentDueAt(tdo, now);
}

/** A connection closed: what it still owes, unless that is less than recording it costs (a row, 1 µ$). */
export async function settleClosed(tdo: TopicDO, ws: WebSocket): Promise<void> {
  const a = ws.deserializeAttachment() as WsAttachment | null;
  if (!a || !tdo.meta) return;
  const now = Date.now(), ms = rentOwed(tdo, ws, now), nanos = tdo.rentNanosOf(ms);
  ws.serializeAttachment({ ...a, since: now });
  if (nanos < 1000) return;
  await money.withMoney(tdo, async () => {
    tdo.nanoDebt += Math.ceil(nanos);
    tdo.kv.put("nano_debt", tdo.nanoDebt);
  });
  if (tdo.nanoDebt >= RENT_FLUSH_MICROS * 1000) await money.spendOwner(tdo, 0, 0, undefined, 0, true);
  await capConnectionRent(tdo, [{ ms, token: a.rentToken }]);
}

/**
 * Connection rent is a recurring charge a token or DBA credential causes (DBA B11 J5): the
 * owner pays it, and it also counts against the opening caller's caps (a credential's approved
 * monthly budget), like reads. Fractions carry per identity; an exhausted cap closes its streams.
 */
async function capConnectionRent(tdo: TopicDO, owed: { ms: number; token?: RentToken | null }[]) {
  const byToken = new Map<string, { token: RentToken; ms: number }>();
  for (const { ms, token } of owed) if (token) { const g = byToken.get(token.id) ?? { token, ms: 0 }; g.ms += ms; byToken.set(token.id, g); }
  for (const { token, ms } of byToken.values()) {
    const key = `rent_nanos:${token.id}`;
    const carry = (tdo.kv.get<number>(key) ?? 0) + tdo.rentNanosOf(ms);
    const micros = Math.floor(carry / 1000);
    // Batched like the rent itself: one counter update (≈2.15 µ$) per 30 µ$, which bounds a cap overrun.
    if (micros < RENT_FLUSH_MICROS) { tdo.kv.put(key, carry); continue; }
    const r = await accountStub(tdo.env, token.account).trackTokenSpend(token.id, micros, { tokenDaily: token.daily, tokenTotal: token.total }).catch(() => null);
    if (r && !r.ok) { tdo.kv.put(key, 0); closeRentToken(tdo, token.id); continue; }
    tdo.kv.put(key, carry - (r ? micros * 1000 : 0));
  }
}

function closeRentToken(tdo: TopicDO, tokenId: string) {
  for (const ws of tdo.ctx.getWebSockets()) {
    if ((ws.deserializeAttachment() as WsAttachment | null)?.rentToken?.id === tokenId) { try { ws.close(4402, "spend cap reached"); } catch { /* already closed */ } }
  }
}

function closeWhere(tdo: TopicDO, matches: (a: WsAttachment) => boolean, code: number, reason: string) {
  for (const ws of tdo.ctx.getWebSockets()) {
    const a = ws.deserializeAttachment() as WsAttachment | null;
    if (a && matches(a)) { try { ws.close(code, reason); } catch { /* already closed */ } }
  }
}

/** Close live connections matching a specific device (e.g. on device pause/revocation). */
export async function closeDevice(tdo: TopicDO, deviceId: string, code = 4403, reason = "device revoked"): Promise<void> {
  closeWhere(tdo, (a) => a.deviceId === deviceId, code, reason);
}

/** Close live connections opened with a revoked API token (PRINCIPLES.md §10.2). */
export async function closeToken(tdo: TopicDO, tokenId: string, code = 4403, reason = "token revoked"): Promise<void> {
  closeWhere(tdo, (a) => a.tokenId === tokenId, code, reason);
}

/** Close live connections opened through a Google or GitHub sign-in the account no longer has. */
export async function closeSignin(tdo: TopicDO, signin: string): Promise<void> {
  closeWhere(tdo, (a) => a.signin === signin, 4403, "sign-in removed");
}

/** Close live connections authenticated through devicebasedauth.org (on unlink/replace, PRINCIPLES.md §10.2). */
export async function closeDbaDevices(tdo: TopicDO, code = 4403, reason = "devicebasedauth.org account unlinked"): Promise<void> {
  closeWhere(tdo, (a) => !!(a.deviceId?.startsWith("dba:") || a.tokenId?.startsWith("dba:")), code, reason);
}
