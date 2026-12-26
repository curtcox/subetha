// Turning problem reports on for a topic, and changing its key, for the CLI and the local MCP server.
import type { SubEtha } from "../client.ts";
import { checkSealingKey, generateSealingKey, REPORT_DEFAULTS, type SealingPublicJwk } from "../protocol/index.ts";
import { publicOf, type ReportKeys } from "./reader.ts";

/** This device's private keys for a topic's reports: a file only the user can read. */
export interface ReportKeyStore { path: (topic: string) => string; read: (topic: string) => Promise<ReportKeys | null>; write: (topic: string, keys: ReportKeys) => Promise<void> }

/** What an app needs to send reports. None of it is secret. */
export interface ReportsAppSetting { topic: string; key: SealingPublicJwk; days: number }

const MAX_KEYS = 4;

/** Puts `key` first among the keys the topic takes now (`now`). Keys its owner has removed stay removed. */
async function takeKey(client: SubEtha, topic: string, now: Awaited<ReturnType<SubEtha["reportSettings"]>>["reports"], key: SealingPublicJwk, send: <T>(change: () => Promise<T>) => Promise<T>): Promise<ReportsAppSetting> {
  const reports = { ...now, keys: [key, ...(now?.keys ?? []).filter((k) => k.x !== key.x)].slice(0, MAX_KEYS) };
  const set = await send(() => client.setReportSettings(topic, reports));
  // The topic's real name: an app's visitors have no "@me/". Apps tell people the days, and refuse a setting without them.
  return { topic: set.topic, key, days: set.reports?.retention_days ?? REPORT_DEFAULTS.retention_days };
}

/**
 * Makes a key, saves it first, then tells the relay: a key the relay has and we lost would seal reports
 * nobody can open. Running it again after a failure, or while the owner's approval is pending, goes on
 * with the key already saved, so it asks for the same thing. `send` wraps the one call that changes the topic.
 */
export async function setUpReports(client: SubEtha, topic: string, store: ReportKeyStore, rotate: boolean, send: <T>(change: () => Promise<T>) => Promise<T> = (change) => change()): Promise<ReportsAppSetting> {
  const had = (await store.read(topic))?.keys ?? [];
  if (rotate && !had.length) throw new Error(`no key for ${topic} on this device; run: subetha reports init ${topic}`);
  const now = (await client.reportSettings(topic)).reports;
  const taken = now?.keys ?? [], isTaken = (k: JsonWebKey) => taken.some((t) => t.x === k.x);
  if (taken.length && !had.some((k) => k.x === taken[0]!.x)) throw new Error(`${topic} already takes reports with a key that isn't on this device. Copy its key file to ${store.path(topic)}, or a new key would leave the old reports unreadable here`);
  // Saved here but not taken there yet: an earlier run made it and didn't get through.
  const waiting = !!had.length && !isTaken(had[0]!);
  const keep = waiting || (!rotate && had.length) ? had : [(await generateSealingKey()).privateJwk, ...had];
  if (keep !== had) await store.write(topic, { keys: keep });
  return takeKey(client, topic, now, publicOf(keep[0]!), send);
}

/**
 * Takes reports sealed to a key somebody else keeps, such as a service that opens them for you. Only
 * its public half is needed. `rotate` puts it before the topic's keys, which stay taken.
 */
export async function useReportKey(client: SubEtha, topic: string, jwk: unknown, rotate: boolean, send: <T>(change: () => Promise<T>) => Promise<T> = (change) => change()): Promise<ReportsAppSetting> {
  const key = await checkSealingKey(jwk);
  const now = (await client.reportSettings(topic)).reports;
  const taken = now?.keys ?? [];
  if (!rotate && taken.length && taken[0]!.x !== key.x) throw new Error(`${topic} already takes reports with another key. To change it, run: subetha reports rotate ${topic} --key …`);
  return takeKey(client, topic, now, key, send);
}
