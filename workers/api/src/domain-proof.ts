import { DurableObject } from "cloudflare:workers";
import { ApiError, type ErrorCode } from './errors.ts';
import type { Env } from './types.ts';

interface ProofDocument {
  format: string;
  hostname: string;
  account: string;
  challenge: string;
  expires_at: number;
}

const FORMAT = 'dba-domain-proof/1';
const KEY_HEADER = 'X-DBA-Domain-Proof-Key';
const DOCUMENT_PATH = '/.well-known/devicebasedauth.json';
const MAX_SECONDS = 900;
const NO_STORE = { 'Cache-Control': 'no-store' };

function error(code: ErrorCode, message: string) {
  return new ApiError(code, message).toResponse(NO_STORE);
}

/** Compares SHA-256 digests so neither the key's content nor its length shows in timing. */
async function matchesKey(request: Request, key: string) {
  const supplied = request.headers.get(KEY_HEADER);
  if (!supplied) return false;
  const encoder = new TextEncoder();
  const digest = async (value: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
  const [actual, expected] = await Promise.all([digest(supplied), digest(key)]);
  let difference = 0;
  for (let i = 0; i < expected.length; i++) difference |= actual[i]! ^ expected[i]!;
  return difference === 0;
}

async function readDocument(request: Request, hostname: string): Promise<ProofDocument | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  let size = 0;
  let text = '';
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      const { value } = chunk;
      size += value.byteLength;
      if (size > 4096) { await reader.cancel(); return null; }
      text += decoder.decode(value, { stream: true });
    }
    const { format, hostname: name, account, challenge, expires_at } = JSON.parse(text + decoder.decode());
    const now = Math.floor(Date.now() / 1000);
    if (format !== FORMAT || name !== hostname || typeof account !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(account) ||
        typeof challenge !== 'string' || !/^dbadp_[A-Za-z0-9_-]{1,1900}\.[A-Za-z0-9_-]{43}$/.test(challenge) ||
        !Number.isSafeInteger(expires_at) || expires_at <= now || expires_at > now + MAX_SECONDS) return null;
    return { format, hostname: name, account, challenge, expires_at };
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  }
}

/** Publish DBA proof JSON on the configured origin using a dedicated operator credential. */
export async function domainProof(request: Request, env: Env, origin: string) {
  const url = new URL(request.url);
  const publicRead = url.pathname === DOCUMENT_PATH;
  const key = env.DBA_DOMAIN_PROOF_KEY;
  if (url.origin !== new URL(origin).origin || !key || !/^[A-Za-z0-9_-]{32,128}$/.test(key)) {
    return error('not_found', 'Domain proof publication is unavailable on this origin');
  }
  if (!publicRead && !await matchesKey(request, key)) {
    return error('unauthorized', 'Domain proof publishing key required');
  }
  const id = env.DOMAIN_PROOFS.idFromName(origin);
  const store = env.DOMAIN_PROOFS.get(id);
  const operation = new URL('https://proof.internal/');
  if (request.method === 'PUT') {
    const body = await readDocument(request, url.host);
    if (!body) return error('invalid_domain_proof', 'Expected an unexpired DBA proof for this hostname');
    return store.fetch(operation.href, { method: 'PUT', body: JSON.stringify(body) });
  }
  if (request.method === 'DELETE') {
    const match = request.headers.get('If-Match');
    if (!match || !/^"dbadp_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}"$/.test(match) || match.length > 2048) {
      return error('proof_precondition_required', 'Send the proof ETag in If-Match');
    }
    return store.fetch(operation.href, { method: 'DELETE', headers: { 'If-Match': match } });
  }
  return store.fetch(operation.href);
}

/** Store one short-lived proof for an origin. Cleanup cannot delete a newer publication. */
export class DomainProofDO extends DurableObject<Env> {
  private get storage() { return this.ctx.storage; }

  override async fetch(request: Request) {
    const next = request.method === 'PUT' ? await request.json<ProofDocument>() : null;
    return this.storage.transaction(async tx => {
      const now = Date.now();
      const current = await tx.get<ProofDocument>('proof');
      const active = current && current.expires_at * 1000 > now;
      if (next) {
        if (next.expires_at * 1000 <= now) return error('invalid_domain_proof', 'The proof has expired');
        await tx.put('proof', next);
        await tx.setAlarm(next.expires_at * 1000);
        return this.response(next);
      }
      if (request.method === 'DELETE') {
        if (active && request.headers.get('If-Match') !== `"${current.challenge}"`) {
          return error('proof_changed', 'The published proof has changed');
        }
        await tx.delete('proof');
        await tx.deleteAlarm();
        return new Response(null, { status: 204, headers: NO_STORE });
      }
      return active ? this.response(current) : error('not_found', 'No active domain proof');
    });
  }

  override async alarm() {
    await this.storage.transaction(async tx => {
      const current = await tx.get<ProofDocument>('proof');
      if (!current) return;
      const expires = current.expires_at * 1000;
      if (expires <= Date.now()) await tx.delete('proof');
      else await tx.setAlarm(expires);
    });
  }

  response(document: ProofDocument) {
    return Response.json(document, { headers: { ...NO_STORE, ETag: `"${document.challenge}"` } });
  }
}
