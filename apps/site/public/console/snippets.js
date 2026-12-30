// "Copy as …" for the message composer (PLAN §10): the same publish in curl and every SDK.
// Pure: takes the composer's fields, returns source text. Tested in apps/site/test/snippets.test.ts.

/** @typedef {{ baseUrl: string, topic: string, message: string, title?: string, priority?: number, tags?: string[], click?: string, icon?: string, actions?: { action: string, label: string, url?: string, clear?: boolean }[], file?: { name: string, type?: string }, sign?: boolean, markdown?: boolean, idempotencyKey?: string, mode?: string, maxCostUsd?: number, deadlineS?: number, deny?: string[], allow?: string[] }} Pub */

export const LANGUAGES = /** @type {const} */ (["curl", "js", "python", "swift", "kotlin", "dart"]);
/** @type {Record<typeof LANGUAGES[number], string>} */
export const LANGUAGE_NAMES = { curl: "curl", js: "JavaScript", python: "Python", swift: "Swift", kotlin: "Kotlin", dart: "Dart" };

const DEFAULT_BASE = "https://subetha.us";
/** @param {unknown} s */
const sq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`; // POSIX shell single quotes
/** @param {unknown} s */
const dq = (s) => JSON.stringify(String(s)); // JS/Swift/Kotlin/Dart-safe double-quoted string
/** @param {unknown} s */
const py = (s) => JSON.stringify(String(s)); // JSON strings are valid Python literals for BMP text
/** @param {unknown} s */
const dartStr = (s) => `'${String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\$/g, "\\$").replace(/\n/g, "\\n")}'`;
/** @param {unknown} s */
const kt = (s) => dq(s).replace(/\$/g, "\\$");

/** @param {Pub} p */
function norm(p) {
  return {
    baseUrl: (p.baseUrl || DEFAULT_BASE).replace(/\/+$/, ""),
    topic: p.topic,
    message: p.message ?? "",
    title: p.title || undefined,
    priority: p.priority && p.priority !== 3 ? p.priority : undefined,
    tags: (p.tags ?? []).filter(Boolean),
    click: p.click || undefined,
    icon: p.icon || undefined,
    actions: Array.isArray(p.actions) && p.actions.length ? p.actions : undefined,
    file: p.file?.name ? { name: p.file.name, type: p.file.type || "application/octet-stream" } : undefined,
    sign: !!p.sign,
    markdown: !!p.markdown,
    idempotencyKey: p.idempotencyKey || undefined,
    mode: p.mode && p.mode !== "any" ? p.mode : undefined,
    maxCostUsd: typeof p.maxCostUsd === "number" && !Number.isNaN(p.maxCostUsd) ? p.maxCostUsd : undefined,
    deadlineS: typeof p.deadlineS === "number" && Number.isInteger(p.deadlineS) && p.deadlineS >= 1 ? p.deadlineS : undefined,
    deny: (p.deny ?? []).filter(Boolean),
    allow: (p.allow ?? []).filter(Boolean),
  };
}

/** The options JavaScript and Swift write the same way. @param {ReturnType<typeof norm>} p */
function common(p) {
  const o = [];
  if (p.title) o.push(`title: ${dq(p.title)}`);
  if (p.priority) o.push(`priority: ${p.priority}`);
  if (p.tags.length) o.push(`tags: ${JSON.stringify(p.tags)}`);
  if (p.click) o.push(`click: ${dq(p.click)}`);
  if (p.icon) o.push(`icon: ${dq(p.icon)}`);
  return o;
}

/** @param {string} lang @param {Pub} pub */
export function snippet(lang, pub) {
  const p = norm(pub);
  const custom = p.baseUrl !== DEFAULT_BASE;
  const hasRoute = p.mode || p.maxCostUsd !== undefined || p.deadlineS !== undefined || p.deny.length || p.allow.length;
  switch (lang) {
    case "curl": {
      const parts = ["curl", `-H "Authorization: Bearer $SUBETHA_TOKEN"`];
      if (p.title) parts.push(`-H ${sq(`X-Title: ${p.title}`)}`);
      if (p.priority) parts.push(`-H "X-Priority: ${p.priority}"`);
      if (p.tags.length) parts.push(`-H ${sq(`X-Tags: ${p.tags.join(",")}`)}`);
      if (p.click) parts.push(`-H ${sq(`X-Click: ${p.click}`)}`);
      if (p.icon) parts.push(`-H ${sq(`X-Icon: ${p.icon}`)}`);
      if (p.actions) parts.push(`-H ${sq(`X-Actions: ${JSON.stringify(p.actions)}`)}`);
      if (p.markdown) parts.push(`-H "X-Markdown: 1"`);
      if (p.idempotencyKey) parts.push(`-H ${sq(`Idempotency-Key: ${p.idempotencyKey}`)}`);
      if (p.mode) parts.push(`-H "X-Route-Mode: ${p.mode}"`);
      if (p.maxCostUsd !== undefined) parts.push(`-H "X-Max-Cost: ${p.maxCostUsd}"`);
      if (p.deadlineS !== undefined) parts.push(`-H "X-Deadline: ${p.deadlineS}"`);
      if (p.deny.length) parts.push(`-H "X-Deny: ${p.deny.join(",")}"`);
      if (p.allow.length) parts.push(`-H "X-Allow: ${p.allow.join(",")}"`);
      if (p.file) {
        parts.push(`-H ${sq(`X-Filename: ${p.file.name}`)}`, `-H ${sq(`Content-Type: ${p.file.type}`)}`);
        if (p.message) parts.push(`-H ${sq(`X-Message: ${p.message}`)}`);
        parts.push(`-T ${sq(p.file.name)}`, sq(`${p.baseUrl}/${p.topic}`));
      } else {
        parts.push(`-d ${sq(p.message)}`, sq(`${p.baseUrl}/${p.topic}`));
      }
      return parts.join(" \\\n  ");
    }
    case "js": {
      const o = common(p);
      if (p.actions) o.push(`actions: ${JSON.stringify(p.actions)}`);
      if (p.markdown) o.push(`contentType: "text/markdown"`);
      if (p.idempotencyKey) o.push(`idempotencyKey: ${dq(p.idempotencyKey)}`);
      if (p.sign) o.push(`sign: true`);
      if (hasRoute) {
        const r = [];
        if (p.mode) r.push(`mode: ${dq(p.mode)}`);
        if (p.maxCostUsd !== undefined) r.push(`maxCostUsd: ${p.maxCostUsd}`);
        if (p.deadlineS !== undefined) r.push(`deadlineS: ${p.deadlineS}`);
        if (p.deny.length) r.push(`deny: ${JSON.stringify(p.deny)}`);
        if (p.allow.length) r.push(`allow: ${JSON.stringify(p.allow)}`);
        o.push(`route: { ${r.join(", ")} }`);
      }
      if (p.file) {
        if (p.message) o.unshift(`message: ${dq(p.message)}`);
        return `import { readFileSync } from "node:fs";
import { SubEtha } from "@subetha/sdk";

const se = new SubEtha({ ${custom ? `baseUrl: ${dq(p.baseUrl)}, ` : ""}token: process.env.SUBETHA_TOKEN });
await se.publishFile(${dq(p.topic)}, { name: ${dq(p.file.name)}, bytes: readFileSync(${dq(p.file.name)}), type: ${dq(p.file.type)} }${o.length ? `, { ${o.join(", ")} }` : ""});`;
      }
      return `import { SubEtha } from "@subetha/sdk";

const se = new SubEtha({ ${custom ? `baseUrl: ${dq(p.baseUrl)}, ` : ""}token: process.env.SUBETHA_TOKEN });
await se.publish(${dq(p.topic)}, ${dq(p.message)}${o.length ? `, { ${o.join(", ")} }` : ""});`;
    }
    case "python": {
      const a = p.file ? [py(p.topic), py(p.file.name), `open(${py(p.file.name)}, "rb").read()`, `content_type=${py(p.file.type)}`] : [py(p.topic), py(p.message)];
      if (p.file && p.message) a.push(`message=${py(p.message)}`);
      if (p.title) a.push(`title=${py(p.title)}`);
      if (p.priority) a.push(`priority=${p.priority}`);
      if (p.tags.length) a.push(`tags=${JSON.stringify(p.tags)}`);
      if (p.click) a.push(`click=${py(p.click)}`);
      if (p.icon) a.push(`icon=${py(p.icon)}`);
      if (p.actions) a.push(`actions=${JSON.stringify(p.actions)}`);
      if (p.markdown) a.push(p.file ? `markdown=True` : `content_type="text/markdown"`);
      if (p.idempotencyKey) a.push(`idempotency_key=${py(p.idempotencyKey)}`);
      if (hasRoute) {
        const r = [];
        if (p.mode) r.push(`"mode": ${py(p.mode)}`);
        if (p.maxCostUsd !== undefined) r.push(`"max_cost_usd_micros": ${Math.floor(p.maxCostUsd * 1e6)}`);
        if (p.deadlineS !== undefined) r.push(`"deadline_s": ${p.deadlineS}`);
        if (p.deny.length) r.push(`"deny": ${JSON.stringify(p.deny)}`);
        if (p.allow.length) r.push(`"allow": ${JSON.stringify(p.allow)}`);
        a.push(`route={${r.join(", ")}}`);
      }
      return `import os
from subetha import Client

c = Client(${custom ? `${py(p.baseUrl)}, ` : ""}token=os.environ["SUBETHA_TOKEN"])
c.${p.file ? "publish_file" : "publish"}(${a.join(", ")})`;
    }
    case "swift": {
      const o = common(p);
      if (p.markdown) o.push(`contentType: "text/markdown"`);
      if (p.idempotencyKey) o.push(`idempotencyKey: ${dq(p.idempotencyKey)}`);
      if (hasRoute) {
        const r = [];
        if (p.mode) r.push(`mode: .${p.mode}`);
        if (p.maxCostUsd !== undefined) r.push(`maxCostUSD: ${p.maxCostUsd}`);
        if (p.deadlineS !== undefined) r.push(`deadlineSeconds: ${p.deadlineS}`);
        if (p.deny.length) r.push(`deny: ${JSON.stringify(p.deny)}`);
        if (p.allow.length) r.push(`allow: ${JSON.stringify(p.allow)}`);
        o.push(`route: Route(${r.join(", ")})`);
      }
      return `import SubEtha

let client = SubEtha(${custom ? `baseURL: URL(string: ${dq(p.baseUrl)})!, ` : ""}token: ProcessInfo.processInfo.environment["SUBETHA_TOKEN"])
try await client.publish(${dq(p.topic)}, ${dq(p.message)}${o.length ? `, PublishOptions(${o.join(", ")})` : ""})`;
    }
    case "kotlin": {
      const o = [];
      if (p.title) o.push(`title = ${kt(p.title)}`);
      if (p.priority) o.push(`priority = ${p.priority}`);
      if (p.tags.length) o.push(`tags = listOf(${p.tags.map(kt).join(", ")})`);
      if (p.click) o.push(`click = ${kt(p.click)}`);
      if (p.icon) o.push(`icon = ${kt(p.icon)}`);
      if (p.markdown) o.push(`contentType = "text/markdown"`);
      if (p.idempotencyKey) o.push(`idempotencyKey = ${kt(p.idempotencyKey)}`);
      if (hasRoute) {
        const r = [];
        if (p.mode) r.push(`mode = RouteMode.${p.mode.toUpperCase()}`);
        if (p.maxCostUsd !== undefined) r.push(`maxCostUsd = ${p.maxCostUsd}`);
        if (p.deadlineS !== undefined) r.push(`deadlineS = ${p.deadlineS}`);
        if (p.deny.length) r.push(`deny = listOf(${p.deny.map(kt).join(", ")})`);
        if (p.allow.length) r.push(`allow = listOf(${p.allow.map(kt).join(", ")})`);
        o.push(`route = Route(${r.join(", ")})`);
      }
      return `import us.subetha.*

val client = SubEtha(${custom ? `baseUrl = ${kt(p.baseUrl)}, ` : ""}token = System.getenv("SUBETHA_TOKEN"))
client.publish(${kt(p.topic)}, ${kt(p.message)}${o.length ? `, PublishOptions(${o.join(", ")})` : ""})`;
    }
    case "dart": {
      const o = [];
      if (p.title) o.push(`title: ${dartStr(p.title)}`);
      if (p.priority) o.push(`priority: ${p.priority}`);
      if (p.tags.length) o.push(`tags: [${p.tags.map(dartStr).join(", ")}]`);
      if (p.click) o.push(`click: ${dartStr(p.click)}`);
      if (p.icon) o.push(`icon: ${dartStr(p.icon)}`);
      if (p.markdown) o.push(`contentType: 'text/markdown'`);
      if (p.idempotencyKey) o.push(`idempotencyKey: ${dartStr(p.idempotencyKey)}`);
      if (hasRoute) {
        const r = [];
        if (p.mode) r.push(`mode: RouteMode.${p.mode}`);
        if (p.maxCostUsd !== undefined) r.push(`maxCostUsd: ${p.maxCostUsd}`);
        if (p.deadlineS !== undefined) r.push(`deadlineS: ${p.deadlineS}`);
        if (p.deny.length) r.push(`deny: [${p.deny.map(dartStr).join(", ")}]`);
        if (p.allow.length) r.push(`allow: [${p.allow.map(dartStr).join(", ")}]`);
        o.push(`route: Route(${r.join(", ")})`);
      }
      return `import 'dart:io';
import 'package:subetha/subetha.dart';

final client = SubEtha(${custom ? `baseUrl: ${dartStr(p.baseUrl)}, ` : ""}token: Platform.environment['SUBETHA_TOKEN']);
await client.publish(${dartStr(p.topic)}, ${dartStr(p.message)}${o.length ? `, PublishOptions(${o.join(", ")})` : ""});`;
    }
    default:
      throw new Error(`unknown language: ${lang}`);
  }
}
