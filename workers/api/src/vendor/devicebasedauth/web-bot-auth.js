/**
 * Web Bot Auth (STATUS B17 VX13; RFC 9421 HTTP Message Signatures with the IETF web-bot-auth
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

const refuse = reason => ({ ok: false, reason });

/**
 * Verify a request's Web Bot Auth signature. `request` is a Request or { method, url, headers };
 * `directories` maps an agent origin to its directory ({ keys: [Ed25519 JWKs] }); `agents` is the
 * known-agent list (KNOWN_AGENTS). Returns { ok: true, agent, name, vendor, keyid, label, created,
 * expires, nonce } or { ok: false, reason } with reason one of: missing_headers, malformed,
 * not_web_bot_auth, unsupported_alg, missing_param, validity_too_long, expired, not_yet_valid,
 * missing_component, unknown_agent, unknown_key, bad_signature.
 */
export async function verifyWebBotAuth(request, { directories = {}, now = Math.floor(Date.now() / 1000), agents = KNOWN_AGENTS } = {}) {
  const headers = request.headers;
  const input = header(headers, 'signature-input');
  const sigs = header(headers, 'signature');
  if (!input || !sigs) return refuse('missing_headers');
  let inputs, signatures, agentItem, agentDict;
  const rawAgent = header(headers, 'signature-agent');
  try {
    inputs = reader(input).dictionary();
    signatures = reader(sigs).dictionary();
  } catch { return refuse('malformed'); }
  if (rawAgent != null) {
    try { agentItem = reader(rawAgent).item().value; } catch {
      try { agentDict = reader(rawAgent).dictionary(); } catch { return refuse('malformed'); }
    }
    if (agentItem !== undefined && typeof agentItem !== 'string') return refuse('malformed');
  }
  const label = [...inputs.keys()].find(k => inputs.get(k).params.tag === WEB_BOT_AUTH_TAG);
  if (!label) return refuse('not_web_bot_auth');
  const { value: items, params } = inputs.get(label);
  const signature = signatures.get(label)?.value;
  if (!Array.isArray(items) || !signature?.bytes) return refuse('malformed');
  const components = [];
  for (const { value: name, params: p } of items) {
    const keys = Object.keys(p);
    if (typeof name !== 'string' || (name.startsWith('@') ? !COMPONENTS.has(name) : !/^[a-z0-9!#$%&'*+\-.^_`|~]+$/.test(name))) return refuse('malformed');
    if (!keys.length) components.push(name);
    else if (name === 'signature-agent' && keys.length === 1 && typeof p.key === 'string') components.push({ name, key: p.key });
    else return refuse('malformed');
  }
  if (new Set(components.map(serializeId)).size !== components.length) return refuse('malformed');
  if (params.alg !== undefined && params.alg !== 'ed25519') return refuse('unsupported_alg');
  const { created, expires, keyid } = params;
  if (!Number.isSafeInteger(created) || !Number.isSafeInteger(expires) || typeof keyid !== 'string') return refuse('missing_param');
  if (expires <= created || expires - created > WEB_BOT_AUTH_MAX_VALIDITY_S) return refuse('validity_too_long');
  if (now >= expires) return refuse('expired');
  if (created > now + WEB_BOT_AUTH_SKEW_S) return refuse('not_yet_valid');
  // The agent is the Signature-Agent value the signature covers: the item, or the dictionary
  // member named by the first covered "signature-agent";key=.
  const keyed = components.find(c => typeof c === 'object');
  let agentHeader;
  if (agentItem !== undefined) agentHeader = components.includes('signature-agent') ? agentItem : null;
  else if (agentDict) { const member = keyed && agentDict.get(keyed.key); agentHeader = member && typeof member.value === 'string' ? member.value : null; }
  if (!components.includes('@authority') || agentHeader === null) return refuse('missing_component');
  if (agentHeader === undefined || !Object.hasOwn(agents, agentHeader)) return refuse('unknown_agent');
  let jwk;
  for (const k of directories[agentHeader]?.keys ?? []) {
    try { if (await ed25519Thumbprint(k) === keyid) { jwk = k; break; } } catch { /* not an Ed25519 key */ }
  }
  if (!jwk) return refuse('unknown_key');
  let base;
  try { base = signatureBase({ method: request.method, url: request.url, headers }, components, params); } catch (error) { return refuse(error.reason || 'malformed'); }
  let ok = false;
  try {
    const key = await crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', x: jwk.x }, { name: 'Ed25519' }, false, ['verify']);
    ok = await crypto.subtle.verify('Ed25519', key, Uint8Array.from(atob(signature.bytes), c => c.charCodeAt(0)), encoder.encode(base));
  } catch { ok = false; }
  if (!ok) return refuse('bad_signature');
  const nonce = typeof params.nonce === 'string' ? params.nonce : null;
  return { ok: true, agent: agentHeader, name: agents[agentHeader].name, vendor: agents[agentHeader].vendor, keyid, label, created, expires, nonce };
}
