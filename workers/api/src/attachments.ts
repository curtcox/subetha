// Attachment files in R2 (PLAN §4): stored before the publish that charges for them, then
// recorded in D1 (for downloads and storage rent) once the message exists, or deleted if it doesn't.
import { ulid, type Envelope } from "@subetha/sdk/protocol";
import { topicStub } from "./durable/topic.ts";
import { ApiError } from "./errors.ts";
import { deleteR2Files } from "./chat/media.ts";
import type { Env } from "./types.ts";

export interface AttachmentFile { name: string; type: string; bytes: Uint8Array }

/** Puts the file in R2 (unless this is a dry run) and returns its id and the envelope attachment. */
export async function storeAttachment(env: Env, file: AttachmentFile, dryRun = false): Promise<{ fileId: string; attachment: NonNullable<Envelope["attachment"]> }> {
  if (!env.FILES) throw new ApiError("unsupported", "attachments are not enabled");
  const fileId = ulid().toLowerCase();
  const attachment = { name: file.name, url: `${env.BASE_URL}/file/${fileId}/${encodeURIComponent(file.name)}`, size: file.bytes.length, type: file.type };
  if (!dryRun) await env.FILES.put(`att/${fileId}`, file.bytes, { httpMetadata: { contentType: file.type } });
  return { fileId, attachment };
}

export async function discardAttachment(env: Env, fileId: string) {
  if (env.FILES) await deleteR2Files(env.FILES, [fileId]);
}

/** After the publish: record the file against the stored message, or drop it for a duplicate. */
export async function recordAttachment(env: Env, fileId: string, file: AttachmentFile, topic: string, result: { duplicate: boolean; message: Envelope; store_until?: number }) {
  if (result.duplicate) return discardAttachment(env, fileId);
  const meta = await topicStub(env, topic).getMeta();
  const expires = result.store_until ?? result.message.expires ?? (Math.floor(Date.now() / 1000) + 12 * 3600);
  await env.DB.prepare("INSERT INTO files (id, topic, owner_account_id, name, type, size, message_id, expires, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(fileId, topic, meta!.owner, file.name, file.type, file.bytes.length, result.message.id, expires, Date.now()).run();
}

const DELETE_PAGE_SIZE = 1000;

async function deleteAttachmentRows(env: Env, rows: { id: string }[]): Promise<number> {
  if (!rows.length) return 0;
  if (env.FILES) await deleteR2Files(env.FILES, rows.map((row) => row.id));
  const remove = env.DB.prepare("DELETE FROM files WHERE id = ?");
  await env.DB.batch(rows.map((row) => remove.bind(row.id)));
  return rows.length;
}

async function deleteAttachmentPages(env: Env, select: D1PreparedStatement): Promise<number> {
  let deleted = 0;
  for (let round = 0; round < 50; round++) {
    const { results } = await select.all<{ id: string }>();
    deleted += await deleteAttachmentRows(env, results);
    if (results.length < DELETE_PAGE_SIZE) break;
  }
  return deleted;
}

/** Deletes all R2 attachments and D1 metadata rows for a deleted topic. */
export function deleteTopicAttachments(env: Env, topic: string): Promise<number> {
  return deleteAttachmentPages(env, env.DB.prepare("SELECT id FROM files WHERE topic = ? LIMIT ?").bind(topic, DELETE_PAGE_SIZE));
}

/** Deletes the attachments uploaded with specific messages of a topic (chat deletes purge them). */
export async function deleteMessageAttachments(env: Env, topic: string, messageIds: string[]): Promise<number> {
  if (!messageIds.length) return 0;
  const marks = messageIds.map(() => "?").join(", ");
  const { results } = await env.DB.prepare(`SELECT id FROM files WHERE topic = ? AND upper(message_id) IN (${marks})`).bind(topic, ...messageIds.map((m) => m.toUpperCase())).all<{ id: string }>();
  return deleteAttachmentRows(env, results);
}

/** Deletes all R2 attachments and D1 metadata rows owned by an account (e.g. after freeze grace period). */
export function deleteAccountAttachments(env: Env, accountId: string): Promise<number> {
  return deleteAttachmentPages(env, env.DB.prepare("SELECT id FROM files WHERE owner_account_id = ? LIMIT ?").bind(accountId, DELETE_PAGE_SIZE));
}

export async function deleteExpiredAttachments(env: Env, now: number): Promise<void> {
  if (!env.FILES) return;
  const select = env.DB.prepare("SELECT id FROM files WHERE expires < ? LIMIT ?").bind(Math.floor(now / 1000), DELETE_PAGE_SIZE);
  await deleteAttachmentPages(env, select);
}
