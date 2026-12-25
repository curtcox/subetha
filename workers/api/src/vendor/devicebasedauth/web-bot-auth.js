/**
 * Web Bot Auth (task B17 VX13; RFC 9421 HTTP Message Signatures with the IETF web-bot-auth
 * profile): tell a signed agent browser (ChatGPT agent, Google's agents) from a person's browser,
 * so a site can name the agent in its audit rows and refuse it the sensitive actions.
 *
 * The agent signs `@authority` (and `signature-agent` when it sends that header) with Ed25519,
 * tag "web-bot-auth", `created` and `expires` no more than a day apart, and `keyid` the JWK
 * thumbprint of a key in its directory (https://<agent>/.well-known/http-message-signatures-directory).
 * Fetching and caching directories is the caller's job: verification takes them as data, so it is
 * deterministic and the Python and Go ports pass the same vectors (spec/vectors/web-bot-auth.json).
 * Signature-Agent may be an item (`"https://chatgpt.com"`, covered as "signature-agent") or a
 * dictionary (`g="https://agent.bot.goog"`, covered as "signature-agent";key="g"). A good
 * signature proves which agent sent the request, never which person it acts for.
 */
import { sha256b64u } from './jose.js';

export const WEB_BOT_AUTH_TAG = 'web-bot-auth';
/** The longest `expires - created` accepted. */
export const WEB_BOT_AUTH_MAX_VALIDITY_S = 86_400;
/** Clock skew allowed for a `created` in the future. */
export const WEB_BOT_AUTH_SKEW_S = 60;
export const WEB_BOT_AUTH_DIRECTORY_PATH = '/.well-known/http-message-signatures-directory';

/** Agents whose signatures DBA and its sibling sites recognize, by Signature-Agent origin. */
export const KNOWN_AGENTS = Object.freeze({
  'https://chatgpt.com': Object.freeze({ name: 'ChatGPT agent', vendor: 'openai' }),
  'https://agent.bot.goog': Object.freeze({ name: 'Google agent', vendor: 'google' })
});

const COMPONENTS = new Set(['@method', '@authority', '@scheme', '@path', '@query']);
const encoder = new TextEncoder();

function header(headers, name) {
  if (typeof headers?.get === 'function') return headers.get(name);
  for (const [key, value] of Object.entries(headers || {})) if (key.toLowerCase() === name) return value;
  return null;
}

// A small reader for the RFC 8941 pieces RFC 9421 uses: sf-string, integer, token, byte sequence,
// inner lists of strings, parameters and dictionaries. Throws on anything else.
function reader(text) {
  let i = 0;
  const fail = () => { throw new Error('malformed structured field'); };
  const ws = () => { while (text[i] === ' ' || text[i] === '\t') i++; };
  const key = () => { const m = /^[a-z*][a-z0-9_\-.*]*/.exec(text.slice(i)); if (!m) fail(); i += m[0].length; return m[0]; };
  const string = () => {
    if (text[i] !== '"') fail();
    let out = '';
    for (i++; i < text.length; i++) {
      const c = text[i];
      if (c === '\\') { const n = text[++i]; if (n !== '"' && n !== '\\') fail(); out += n; } else if (c === '"') { i++; return out; } else if (c < ' ' || c > '~') fail(); else out += c;
    }
    return fail();
  };
  const bare = () => {
    if (text[i] === '"') return string();
    if (text[i] === ':') { const end = text.indexOf(':', i + 1); if (end < 0) fail(); const v = text.slice(i + 1, end); i = end + 1; if (!/^[A-Za-z0-9+/]*={0,2}$/.test(v)) fail(); return { bytes: v }; }
    const n = /^-?\d{1,15}(?![.\d])/.exec(text.slice(i)); if (n) { i += n[0].length; return Number(n[0]); }
    const t = /^[A-Za-z*][!#$%&'*+\-.^_`|~:/A-Za-z0-9]*/.exec(text.slice(i)); if (t) { i += t[0].length; return { token: t[0] }; }
    if (text[i] === '?') { i++; if (text[i] === '0' || text[i] === '1') return text[i++] === '1'; }
    return fail();
  };
  const params = () => {
    const out = {};
    while (text[i] === ';') { i++; ws(); const k = key(); let v = true; if (text[i] === '=') { i++; v = bare(); } out[k] = v; }
    return out;
  };
  const member = () => {
    if (text[i] !== '(') return { value: bare(), params: params() };
    i++;
    const items = [];
    for (;;) { ws(); if (text[i] === ')') { i++; break; } items.push({ value: bare(), params: params() }); if (text[i] !== ' ' && text[i] !== ')') fail(); }
    return { value: items, params: params() };
  };
  const dictionary = () => {
    const out = new Map();
    ws();
    while (i < text.length) {
      const k = key();
      out.set(k, text[i] === '=' ? (i++, member()) : { value: true, params: params() });
      ws();
      if (i >= text.length) break;
      if (text[i++] !== ',') fail();
      ws();
      if (i >= text.length) fail();
    }
    return out;
  };
  return { dictionary, item: () => { ws(); const v = member(); ws(); if (i !== text.length) fail(); return v; } };
}

const quote = s => `"${s.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
const serializeValue = v => typeof v === 'string' ? quote(v) : typeof v === 'number' ? String(v) : typeof v === 'boolean' ? (v ? '?1' : '?0') : v.token;
const serializeId = id => typeof id === 'object' ? `${quote(id.name)};key=${quote(id.key)}` : quote(id);
const serializeParams = params => Object.entries(params).map(([k, v]) => v === true ? `;${k}` : `;${k}=${serializeValue(v)}`).join('');

function componentValue(id, url, headers) {
  if (typeof id === 'object') { // "signature-agent";key="<k>": that dictionary member, serialized
    const member = reader(header(headers, 'signature-agent') ?? '').dictionary().get(id.key);
    return member === undefined || Array.isArray(member.value) ? undefined : `${serializeValue(member.value)}${serializeParams(member.params)}`;
  }
  switch (id) {
    case '@method': return null; // filled by the caller, who has the method
    case '@authority': return url.host.toLowerCase();
    case '@scheme': return url.protocol.slice(0, -1).toLowerCase();
    case '@path': return url.pathname || '/';
    case '@query': return url.search || '?';
    default: { const v = header(headers, id); return v == null ? undefined : String(v).trim(); }
  }
}

/** The RFC 9421 signature base for components and params (params in their serialized order). */
function signatureBase({ method, url, headers }, components, params) {
  const target = new URL(url);
  const lines = components.map(id => {
    const value = id === '@method' ? String(method).toUpperCase() : componentValue(id, target, headers);
    if (value === undefined) throw Object.assign(new Error('missing component'), { reason: 'missing_component' });
    return `${serializeId(id)}: ${value}`;
  });
  const signatureParams = `(${components.map(serializeId).join(' ')})${serializeParams(params)}`;
  return [...lines, `"@signature-params": ${signatureParams}`].join('\n');
}

/** RFC 7638 thumbprint of an Ed25519 public JWK, the keyid Web Bot Auth uses. */
export async function ed25519Thumbprint(jwk) {
  if (jwk?.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string') throw new Error('expected an Ed25519 public JWK');
  return sha256b64u(JSON.stringify({ crv: 'Ed25519', kty: 'OKP', x: jwk.x }));
}

/**
 * Sign a request as an agent (tests, fakes and the vectors): returns the Signature-Agent,
 * Signature-Input and Signature headers to add. `privateJwk` is an Ed25519 JWK with `d`; with
 * `agentKey`, Signature-Agent is sent in the dictionary form under that key.
 */
export async function signWebBotAuth({ method = 'GET', url, headers = {}, agent, agentKey, privateJwk, created, expires, nonce, label = 'sig1', components }) {
  const signed = { ...headers };
  const agentValue = agent && (agentKey ? `${agentKey}=${quote(agent)}` : quote(agent));
  if (agent) signed['signature-agent'] = agentValue;
  const ids = components ?? ['@authority', ...(agent ? [agentKey ? { name: 'signature-agent', key: agentKey } : 'signature-agent'] : [])];
  const params = { created, expires, keyid: await ed25519Thumbprint(privateJwk), alg: 'ed25519', ...(nonce ? { nonce } : {}), tag: WEB_BOT_AUTH_TAG };
  const base = signatureBase({ method, url, headers: signed }, ids, params);
  const key = await crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', x: privateJwk.x, d: privateJwk.d }, { name: 'Ed25519' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('Ed25519', key, encoder.encode(base)));
  const out = { 'Signature-Input': `${label}=(${ids.map(serializeId).join(' ')})${serializeParams(params)}`, Signature: `${label}=:${btoa(String.fromCharCode(...signature))}:` };
  if (agent) out['Signature-Agent'] = agentValue;
  return out;
}

/** Stops verification with one of verifyWebBotAuth's reasons. */
class Refusal extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}
const must = (ok, reason) => { if (!ok) throw new Refusal(reason); };
const parsed = read => { try { return read(); } catch { throw new Refusal('malformed'); } };

/** Signature-Agent as sent: { item } (one string), { dict }, or {} when absent. */
function readAgent(raw) {
  if (raw == null) return {};
  let item;
  try { item = reader(raw).item().value; } catch { return { dict: parsed(() => reader(raw).dictionary()) }; }
  must(item === undefined || typeof item === 'string', 'malformed');
  return { item };
}

const FIELD_NAME = /^[a-z0-9!#$%&'*+\-.^_`|~]+$/;

/** The covered components: a derived or field name, or { name: 'signature-agent', key }. */
function readComponents(items) {
  const components = items.map(({ value: name, params }) => {
    must(typeof name === 'string' && (name.startsWith('@') ? COMPONENTS.has(name) : FIELD_NAME.test(name)), 'malformed');
    const keys = Object.keys(params);
    if (!keys.length) return name;
    must(name === 'signature-agent' && keys.length === 1 && typeof params.key === 'string', 'malformed');
    return { name, key: params.key };
  });
  must(new Set(components.map(serializeId)).size === components.length, 'malformed');
  return components;
}

function checkParams({ alg, created, expires, keyid }, now) {
  must(alg === undefined || alg === 'ed25519', 'unsupported_alg');
  must(Number.isSafeInteger(created) && Number.isSafeInteger(expires) && typeof keyid === 'string', 'missing_param');
  must(expires > created && expires - created <= WEB_BOT_AUTH_MAX_VALIDITY_S, 'validity_too_long');
  must(!(now >= expires), 'expired');
  must(!(created > now + WEB_BOT_AUTH_SKEW_S), 'not_yet_valid');
}

/**
 * The Signature-Agent value the signature covers: the item, or the dictionary member named by the
 * first covered "signature-agent";key=. Null when it covers none, undefined when none was sent.
 */
function coveredAgent({ item, dict }, components) {
  if (item !== undefined) return components.includes('signature-agent') ? item : null;
  if (!dict) return undefined;
  const keyed = components.find(c => typeof c === 'object');
  const member = keyed && dict.get(keyed.key);
  return member && typeof member.value === 'string' ? member.value : null;
}

async function keyNamed(keys, keyid) {
  for (const jwk of keys ?? []) {
    try { if (await ed25519Thumbprint(jwk) === keyid) return jwk; } catch { /* not an Ed25519 key */ }
  }
  throw new Refusal('unknown_key');
}

async function signatureHolds(jwk, signature, base) {
  try {
    const key = await crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', x: jwk.x }, { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, Uint8Array.from(atob(signature.bytes), c => c.charCodeAt(0)), encoder.encode(base));
  } catch { return false; }
}

/** The request's signature base; a component it lacks refuses it. */
function requestBase({ method, url, headers }, components, params) {
  try { return signatureBase({ method, url, headers }, components, params); } catch (error) { throw new Refusal(error.reason || 'malformed'); }
}

async function verifiedAgent(request, { directories, now, agents }) {
  const { headers } = request;
  const input = header(headers, 'signature-input');
  const sigs = header(headers, 'signature');
  must(input && sigs, 'missing_headers');
  const inputs = parsed(() => reader(input).dictionary());
  const signatures = parsed(() => reader(sigs).dictionary());
  const sentAgent = readAgent(header(headers, 'signature-agent'));
  const label = [...inputs.keys()].find(k => inputs.get(k).params.tag === WEB_BOT_AUTH_TAG);
  must(label, 'not_web_bot_auth');
  const { value: items, params } = inputs.get(label);
  const signature = signatures.get(label)?.value;
  must(Array.isArray(items) && signature?.bytes, 'malformed');
  const components = readComponents(items);
  checkParams(params, now);
  const agent = coveredAgent(sentAgent, components);
  must(components.includes('@authority') && agent !== null, 'missing_component');
  must(agent !== undefined && Object.hasOwn(agents, agent), 'unknown_agent');
  const jwk = await keyNamed(directories[agent]?.keys, params.keyid);
  must(await signatureHolds(jwk, signature, requestBase(request, components, params)), 'bad_signature');
  const { created, expires, keyid, nonce } = params;
  return { ok: true, agent, name: agents[agent].name, vendor: agents[agent].vendor, keyid, label, created, expires, nonce: typeof nonce === 'string' ? nonce : null };
}

/**
 * Verify a request's Web Bot Auth signature. `request` is a Request or { method, url, headers };
 * `directories` maps an agent origin to its directory ({ keys: [Ed25519 JWKs] }); `agents` is the
 * known-agent list (KNOWN_AGENTS). Returns { ok: true, agent, name, vendor, keyid, label, created,
 * expires, nonce } or { ok: false, reason } with reason one of: missing_headers, malformed,
 * not_web_bot_auth, unsupported_alg, missing_param, validity_too_long, expired, not_yet_valid,
 * missing_component, unknown_agent, unknown_key, bad_signature.
 */
export async function verifyWebBotAuth(request, { directories = {}, now = Math.floor(Date.now() / 1000), agents = KNOWN_AGENTS } = {}) {
  try { return await verifiedAgent(request, { directories, now, agents }); } catch (error) {
    if (error instanceof Refusal) return { ok: false, reason: error.reason };
    throw error;
  }
}
