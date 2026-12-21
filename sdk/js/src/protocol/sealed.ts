// Seal a secret to a caller-supplied P-256 public key as a compact JWE (RFC 7516; ECDH-ES with
// A256GCM, RFC 7518 §4.6). Wire-compatible with devicebasedauth.org's packages/cli/sealed.js so
// any JOSE library or the `dba` CLI can open it while nothing in between (logs, MCP transcripts,
// proxies) ever sees the plaintext secret.
import { base64urlDecode, base64urlEncode, utf8 } from "./encoding.ts";

const HEADER = { alg: "ECDH-ES", enc: "A256GCM" } as const;
const CURVE = { name: "ECDH", namedCurve: "P-256" } as const;
const decoder = new TextDecoder();

export interface SealingPublicJwk {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
}

const uint32 = (n: number) => new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);

function join(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

const publicPart = (jwk: JsonWebKey): SealingPublicJwk => ({ kty: "EC", crv: "P-256", x: jwk.x!, y: jwk.y! });

const importPublic = (jwk: SealingPublicJwk) => crypto.subtle.importKey("jwk", jwk, CURVE, false, []);

/** Concat KDF (one SHA-256 round, no party info), matching RFC 7518 §4.6.2 and DBA sealed.js. */
async function contentKey(privateKey: CryptoKey, publicKey: CryptoKey, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: publicKey } as unknown as Parameters<SubtleCrypto["deriveBits"]>[0], privateKey, 256));
  const alg = utf8.encode(HEADER.enc);
  const hashed = await crypto.subtle.digest("SHA-256", join([uint32(1), shared, uint32(alg.length), alg, uint32(0), uint32(0), uint32(256)]) as BufferSource);
  return crypto.subtle.importKey("raw", hashed, "AES-GCM", false, [usage]);
}

/** Validates that `jwk` is a public P-256 EC JWK with no private `"d"` component. Throws on invalid input. */
export async function checkSealingKey(jwk: unknown): Promise<SealingPublicJwk> {
  if (!jwk || typeof jwk !== "object" || Array.isArray(jwk)) throw new Error("expected a P-256 public JWK");
  const k = jwk as Record<string, unknown>;
  if (k.kty !== "EC" || k.crv !== "P-256" || typeof k.x !== "string" || typeof k.y !== "string") {
    throw new Error("expected a P-256 public JWK");
  }
  if (k.d !== undefined) throw new Error('it holds a private key ("d"); send only the public key');
  const pub: SealingPublicJwk = { kty: "EC", crv: "P-256", x: k.x, y: k.y };
  await importPublic(pub);
  return pub;
}

/** Seals `text` to a validated P-256 public JWK, returning a compact JWE (ECDH-ES / A256GCM). */
export async function sealTo(jwk: SealingPublicJwk, text: string): Promise<string> {
  const once = (await crypto.subtle.generateKey(CURVE, true, ["deriveBits"])) as CryptoKeyPair;
  const epk = publicPart((await crypto.subtle.exportKey("jwk", once.publicKey)) as JsonWebKey);
  const header = base64urlEncode(utf8.encode(JSON.stringify({ ...HEADER, epk })));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await contentKey(once.privateKey, await importPublic(jwk), "encrypt");
  const sealed = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: utf8.encode(header) as BufferSource },
    key,
    utf8.encode(text) as BufferSource,
  ));
  return [header, "", base64urlEncode(iv), base64urlEncode(sealed.slice(0, -16)), base64urlEncode(sealed.slice(-16))].join(".");
}

/** Generates a one-time P-256 key pair for sealing a token secret (`{ publicJwk, privateJwk }`). */
export async function generateSealingKey(): Promise<{ publicJwk: SealingPublicJwk; privateJwk: JsonWebKey }> {
  const pair = (await crypto.subtle.generateKey(CURVE, true, ["deriveBits"])) as CryptoKeyPair;
  const privateJwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
  return { publicJwk: publicPart(privateJwk), privateJwk };
}

/** Opens a compact JWE created by `sealTo` using the matching private P-256 JWK. */
export async function openSealed(privateJwk: JsonWebKey, jwe: string): Promise<string> {
  const [header, wrapped, iv, body, tag, extra] = String(jwe).split(".");
  if (!header || wrapped !== "" || !iv || !body || !tag || extra !== undefined) {
    throw new Error("not a secret sealed with ECDH-ES and A256GCM");
  }
  const parsed = JSON.parse(decoder.decode(base64urlDecode(header))) as { alg?: string; enc?: string; epk?: unknown };
  if (parsed.alg !== HEADER.alg || parsed.enc !== HEADER.enc) {
    throw new Error("not a secret sealed with ECDH-ES and A256GCM");
  }
  const epk = await checkSealingKey(parsed.epk);
  const mine = await crypto.subtle.importKey("jwk", privateJwk, CURVE, false, ["deriveBits"]);
  const key = await contentKey(mine, await importPublic(epk), "decrypt");
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: base64urlDecode(iv) as BufferSource, additionalData: utf8.encode(header) as BufferSource },
    key,
    join([base64urlDecode(body), base64urlDecode(tag)]) as BufferSource,
  );
  return decoder.decode(plain);
}
