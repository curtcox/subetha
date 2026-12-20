/**
 * Device key ids (todo/device_principals.md DP1, spec/credential.md §3): `dk_` + the RFC 7638
 * thumbprint of the first key a device enrolled with. Rotation proves both keys, so the id
 * survives it, and every credential the device holds, from any account, carries the same one.
 * It identifies a device without saying who owns it.
 */
export const DEVICE_KEY_ID = /^dk_[A-Za-z0-9_-]{43}$/;

/** The device key id of a device whose first key has this thumbprint. */
export function deviceKeyId(jkt) {
  if (typeof jkt !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(jkt)) throw new Error('A device key id needs a key thumbprint');
  return `dk_${jkt}`;
}

/** A credential's device key id: its `dk` claim, or, for credentials issued before it, its key's. */
export function credentialDeviceKeyId(payload) {
  if (typeof payload?.dk === 'string' && DEVICE_KEY_ID.test(payload.dk)) return payload.dk;
  return typeof payload?.cnf?.jkt === 'string' ? deviceKeyId(payload.cnf.jkt) : null;
}
