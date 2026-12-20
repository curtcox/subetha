/**
 * Peer authentication (typ "dba-peer+jwt", spec/peers.md): two devices, or a device and a server,
 * prove to each other which device they are and what they may do, over any channel.
 */
import { b64u, decodeJws, publicJwk, signJws } from './jose.js';
import { CLOCK_SKEW, PROOF_MAX_AGE, VerificationError, htu } from './credential.js';
import { verifyDeviceJws } from './device-jws.js';
import { DEVICE_KEY_ID, credentialDeviceKeyId } from './device-key.js';
import { roleIdOf } from './roles.js';

export const PEER_TYP = 'dba-peer+jwt';
/** Largest peer proof accepted, in characters of the compact JWS. */
export const PEER_MAX_LENGTH = 4096;

const USES = ['answer', 'finish', 'server'];
const CHALLENGE = /^[A-Za-z0-9_-]{22,128}$/;
const fail = (code, message) => { throw new VerificationError(code, message); };
const seconds = () => Math.floor(Date.now() / 1000);
const isDevice = name => typeof name === 'string' && name.startsWith('device:') && DEVICE_KEY_ID.test(name.slice(7));
const isChallenge = value => typeof value === 'string' && CHALLENGE.test(value);

/** Why a proof's claims are malformed, or null. */
function claimsProblem(p) {
  if (!USES.includes(p.use)) return `use must be ${USES.join(', ')}`;
  if (!isDevice(p.to)) return 'to must be device:<dk_…>';
  if (typeof p.peer_chal !== 'string' || p.peer_chal.length < 8 || p.peer_chal.length > 128) return 'peer_chal must have 8 to 128 characters';
  if (p.use === 'answer' ? !isChallenge(p.chal) : p.chal !== undefined) return 'chal must be a challenge of 22 to 128 characters in an answer, and absent otherwise';
  if (p.use === 'server' ? typeof p.htu !== 'string' : p.htu !== undefined) return 'htu must be the URL in a server proof, and absent otherwise';
  if (p.cb !== undefined && (typeof p.cb !== 'string' || !p.cb || p.cb.length > 128)) return 'cb must be a string of at most 128 characters';
  return Number.isSafeInteger(p.iat) ? null : 'iat must be a NumericDate';
}

/**
 * Sign a peer proof. claims: { use, to, peer_chal, chal?, cb?, htu? }. Most callers want createPeer
 * or createServerProof. Throws an Error with code invalid_peer_proof.
 */
export async function createPeerProof({ privateKey, publicJwk: jwk, credential, now = seconds(), ...claims }) {
  const { cid } = typeof credential === 'string' ? decodeJws(credential).payload : credential ?? {};
  const payload = { ...Object.fromEntries(Object.entries(claims).filter(([, value]) => value !== undefined)), iat: now };
  const problem = typeof cid === 'string' ? claimsProblem(payload) : 'a device credential is required';
  if (problem) throw Object.assign(new Error(problem), { code: 'invalid_peer_proof' });
  return signJws({ typ: PEER_TYP, cid, jwk: publicJwk(jwk) }, payload, privateKey);
}

/**
 * Verify a peer proof against its already-verified credential payload: signature, shape, and that
 * it was made for this use, this device, this challenge and this channel, just now.
 * options: { credential, use, to ("device:dk_…", the verifier), peer_chal (the challenge it sent),
 * cb, htu, now }. Returns { header, payload }; throws VerificationError.
 */
export async function verifyPeerProof(jws, { credential, use, to, peer_chal, cb, htu: url, now = seconds() } = {}) {
  const decoded = await verifyDeviceJws(jws, { typ: PEER_TYP, credential, what: 'Peer proof', invalid: 'invalid_peer_proof', maxLength: PEER_MAX_LENGTH });
  const { payload } = decoded;
  const problem = claimsProblem(payload) ?? (payload.use === use ? null : `this proof is for "${payload.use}", not "${use}"`);
  if (problem) fail('invalid_peer_proof', problem);
  if (payload.to !== to) fail('wrong_addressee', `Peer proof is for ${payload.to}`);
  if (payload.peer_chal !== peer_chal) fail('wrong_challenge', 'Peer proof answers another challenge');
  if (payload.cb !== cb || payload.htu !== url) fail('wrong_channel', 'Peer proof was made for another channel or URL');
  if (payload.iat > now + CLOCK_SKEW || payload.iat < now - PROOF_MAX_AGE - CLOCK_SKEW) fail('stale_proof', 'Peer proof iat is outside the allowed window');
  return decoded;
}

/** Check `expect`: { names?: device:… and role:… names the peer may be, action?, resource? }. */
function checkExpectation(expect) {
  const { names, action } = expect ?? {};
  if (names === undefined && action === undefined) throw new Error('expect must say who the peer may be (names) or what it must be allowed to do (action)');
  if (names !== undefined && (!Array.isArray(names) || !names.length || !names.every(n => isDevice(n) || roleIdOf(n)))) throw new Error('expect.names must list device:<dk_…> and role:<role_…> names');
  if (action !== undefined && (typeof action !== 'string' || !action || action.includes('*'))) throw new Error('expect.action must be one action');
}

const refusal = error => {
  if (!(error instanceof VerificationError)) throw error;
  return { allow: false, status: /_unavailable$/.test(error.code) ? 503 : 401, code: error.code, message: error.message, reasons: [] };
};

/** Is the verified peer who we expect, and may it do what we need? Like verifyRequest's answer, with `from`. */
async function judge(verifier, payload, { names, action, resource }) {
  const from = credentialDeviceKeyId(payload);
  if (names && !names.includes(`device:${from}`)) {
    const roles = names.map(roleIdOf).filter(Boolean);
    const copies = await Promise.all(roles.map(id => verifier.readRole(id, payload)));
    if (!copies.some(role => role?.members.includes(from))) {
      if (copies.includes(null)) fail('role_unavailable', 'A role the peer might hold could not be read');
      fail('wrong_peer', `The peer is ${from}, which is none of the expected names`);
    }
  }
  if (action === undefined) return { allow: true, status: 200, code: 'ok', reasons: [], from, account: payload.acct, credential: payload };
  return { ...verifier.decide(payload, { action, resource }, { resolved: await verifier.lookUp(payload) }), from, account: payload.acct, credential: payload };
}

/**
 * One side of one handshake (make a new one each time):
 *   A: hello()         → send it to B
 *   B: answer(hello)   → send it to A
 *   A: finish(answer)  → { allow, code, from, …, finish }: if allow, A knows B; send finish to B
 *   B: accept(finish)  → { allow, code, from, … }: if allow, B knows A
 * options: { verifier (createVerifier for the site the peer's credential is for), privateKey,
 * publicJwk, credential (compact JWS), expect: { names, action, resource }, binding (the same string
 * on both sides of one channel, such as a TLS exporter or a hash of an ECDH exchange), now }.
 */
export function createPeer({ verifier, privateKey, publicJwk: jwk, credential, expect, binding, now = seconds }) {
  checkExpectation(expect);
  const me = `device:${credentialDeviceKeyId(decodeJws(credential).payload)}`;
  const chal = b64u(crypto.getRandomValues(new Uint8Array(32)));
  const key = { privateKey, publicJwk: jwk, credential };
  let state = 'new'; let peer;
  const step = (from, to) => { if (state !== from) throw new Error(`This side of the handshake is ${state}; make a new peer for each handshake`); state = to; };
  const check = async (sent, use) => {
    if (typeof sent?.credential !== 'string' || typeof sent?.proof !== 'string') fail('invalid_peer_proof', `Expected the peer's ${use}: { credential, proof }`);
    const { payload } = await verifier.verify(sent.credential);
    const from = `device:${credentialDeviceKeyId(payload)}`;
    if (from === me) fail('own_device', 'The peer is this same device');
    if (peer && from !== peer.name) fail('wrong_peer', 'The device that finished the handshake is not the one that started it');
    const proof = await verifyPeerProof(sent.proof, { credential: payload, use, to: me, peer_chal: chal, cb: binding, now: now() });
    return { payload, from, proof: proof.payload };
  };
  return {
    hello() { step('new', 'waiting for an answer'); return { from: me, chal }; },
    async answer(hello) {
      step('new', 'waiting for the finish');
      if (!isDevice(hello?.from) || !isChallenge(hello?.chal)) fail('invalid_peer_proof', 'Expected a hello: { from: "device:dk_…", chal }');
      if (hello.from === me) fail('own_device', 'The peer is this same device');
      peer = { name: hello.from };
      return { credential, proof: await createPeerProof({ ...key, use: 'answer', to: hello.from, peer_chal: hello.chal, chal, cb: binding, now: now() }) };
    },
    async finish(answer) {
      step('waiting for an answer', 'finished');
      try {
        const found = await check(answer, 'answer');
        const result = await judge(verifier, found.payload, expect);
        // Only a peer that is allowed learns who this device is.
        return result.allow ? { ...result, finish: { credential, proof: await createPeerProof({ ...key, use: 'finish', to: found.from, peer_chal: found.proof.chal, cb: binding, now: now() }) } } : result;
      } catch (error) { return refusal(error); }
    },
    async accept(finish) {
      step('waiting for the finish', 'finished');
      try { return await judge(verifier, (await check(finish, 'finish')).payload, expect); } catch (error) { return refusal(error); }
    }
  };
}

/**
 * The server's half over HTTP: the two headers to add to the answer of a request whose DPoP proof
 * was verified (`auth` is what authenticateRequest returned), so the client learns which device
 * answered. Put them on every answer to that request, including refusals.
 */
export async function createServerProof({ privateKey, publicJwk: jwk, credential, auth, url, now }) {
  const proof = await createPeerProof({ privateKey, publicJwk: jwk, credential, use: 'server', to: `device:${credentialDeviceKeyId(auth.payload)}`, peer_chal: auth.proof.jti, htu: htu(url), now });
  return { 'DBA-Server-Credential': credential, 'DBA-Server-Proof': proof };
}

/**
 * The client's check of those headers. `dpop` is the DPoP proof it sent, `credential` its own, `url`
 * the address it asked. Answers as finish() does. It proves which device took part, not that the
 * body is unchanged: TLS does that.
 */
export async function verifyServerProof(headers, { verifier, credential, dpop, url, expect, now = seconds() }) {
  checkExpectation(expect);
  try {
    const [theirs, proof] = [headers.get('DBA-Server-Credential'), headers.get('DBA-Server-Proof')];
    if (!theirs || !proof) fail('server_proof_required', 'The server did not prove which device it is');
    const { payload } = await verifier.verify(theirs);
    await verifyPeerProof(proof, { credential: payload, use: 'server', to: `device:${credentialDeviceKeyId(decodeJws(credential).payload)}`, peer_chal: decodeJws(dpop).payload.jti, htu: htu(url), now });
    return await judge(verifier, payload, expect);
  } catch (error) { return refusal(error); }
}
