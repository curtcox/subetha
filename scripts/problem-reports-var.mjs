#!/usr/bin/env node
// The relay's own report topic, for a deploy (^diag-relay-variable): checks PROBLEM_REPORTS, the line
// `subetha reports init` prints, and prints it as wrangler's --var value on one line. Unset prints
// nothing, so nobody sees a button. A wrong one stops the deploy instead of quietly hiding the button.
//
//   PROBLEM_REPORTS='{"topic":"@you/reports","key":{…},"days":30}' node --experimental-strip-types scripts/problem-reports-var.mjs
import { isMain } from "./lib/cli.mjs";
import { checkSealingKey, isSealingKeyShape, isTopic } from "../sdk/js/src/protocol/index.ts";

/** The setting as the Worker reads it, or "" when there is none. Throws, without repeating the value, when it is wrong. @param {string} [text] */
export async function problemReportsVar(text) {
  if (!text?.trim()) return "";
  let value;
  try { value = JSON.parse(text); } catch { throw new Error("it isn't JSON; paste the whole line `subetha reports init` prints"); }
  const { topic, key, days, ...other } = Object(value);
  if (Object.keys(other).length) throw new Error("it holds only topic, key and days");
  if (typeof topic !== "string" || !isTopic(topic) || !topic.startsWith("@") || topic.startsWith("@me/")) throw new Error('topic must be a topic in full, such as "@you/reports" (visitors have no "@me/")');
  if (key && typeof key === "object" && "d" in key) throw new Error("key holds the PRIVATE key. Anyone who saw it can open the reports: run `subetha reports rotate` and use the line it prints");
  if (!isSealingKeyShape(key)) throw new Error("key must be a public P-256 key with only kty, crv, x and y");
  await checkSealingKey(key).catch(() => { throw new Error("key is not on the P-256 curve; copy it again"); });
  if (!Number.isInteger(days) || days < 1 || days > 90) throw new Error("days must be the topic's retention_days, 1 to 90");
  return JSON.stringify({ topic, key: { kty: key.kty, crv: key.crv, x: key.x, y: key.y }, days });
}

if (isMain(import.meta.url)) {
  try { process.stdout.write(await problemReportsVar(process.env.PROBLEM_REPORTS)); }
  catch (e) {
    console.error(`::error title=PROBLEM_REPORTS is wrong::${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
