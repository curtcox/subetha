/**
 * Framing for channels between two nearby devices (spec/local-channels.md): a JSON value as a set of
 * QR codes, or as Bluetooth LE chunks. Framing only puts the pieces back together. What they say is
 * checked as always: a handshake by createPeer, a message by verifyMessage.
 */
import { sha256b64u } from './jose.js';

/** The largest JSON text carried, in characters: room for a 16 KiB credential and a 16 KiB message. */
export const LOCAL_MAX_LENGTH = 40000;
/** Characters of JSON in one QR code by default: a code a phone reads from a laptop screen. */
export const QR_FRAME_SIZE = 600;
const MAX_FRAMES = 99;
const FRAME = /^dba1:([A-Za-z0-9_-]{8}):([1-9]\d?)\/([1-9]\d?):([\x20-\x7e]+)$/;

const fail = message => { throw Object.assign(new Error(message), { code: 'invalid_frame' }); };
/** JSON in ASCII, so that one character is one byte in every reader. */
const asciiJson = value => JSON.stringify(value).replace(/[\u007f-\uffff]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
const digest = async text => (await sha256b64u(text)).slice(0, 8);

/** The texts of the QR codes that carry `value`, in order: `dba1:<digest>:<n>/<of>:<part of the JSON>`. */
export async function qrFrames(value, { size = QR_FRAME_SIZE } = {}) {
  const text = asciiJson(value);
  if (text.length > LOCAL_MAX_LENGTH) fail(`At most ${LOCAL_MAX_LENGTH} characters can be sent this way`);
  const of = Math.ceil(text.length / size);
  if (of > MAX_FRAMES) fail(`That needs ${of} codes; the most is ${MAX_FRAMES}. Use a larger size`);
  const id = await digest(text);
  return Array.from({ length: of }, (_, i) => `dba1:${id}:${i + 1}/${of}:${text.slice(i * size, (i + 1) * size)}`);
}

/**
 * Puts scanned codes back together, in any order and scanned any number of times. add(text) answers
 * null for a code that is not one of these, { have, of } while some are missing, and
 * { have, of, value } once. A code from another set starts over with that set.
 */
export function createQrReader() {
  let set = null;
  return {
    async add(scanned) {
      const match = FRAME.exec(String(scanned).replace(/[\r\n]+$/, ''));
      if (!match) return null;
      const [, id, n, of] = match; const part = match[4];
      if (Number(n) > Number(of)) return null;
      if (set?.id !== id || set.of !== Number(of)) set = { id, of: Number(of), parts: new Map() };
      set.parts.set(Number(n), part);
      const progress = { have: set.parts.size, of: set.of };
      if (progress.have < progress.of) return progress;
      const text = Array.from({ length: set.of }, (_, i) => set.parts.get(i + 1)).join('');
      set = null;
      if (text.length > LOCAL_MAX_LENGTH || await digest(text) !== id) fail('The codes do not fit together; scan them again');
      try { return { ...progress, value: JSON.parse(text) }; } catch { return fail('The codes do not hold JSON'); }
    }
  };
}

/** CRC-16/CCITT-FALSE: catches a chunk put in the wrong place, not tampering. */
export function crc16(bytes) {
  let crc = 0xffff;
  for (const byte of bytes) { crc ^= byte << 8; for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff; }
  return crc;
}

/** The GATT service of spec/local-channels.md §4 and its two characteristics. */
export const BLE = Object.freeze({
  service: '64626131-7065-4572-8000-6c6f63616c00', // "dba1" "pe" … "local"
  inbox: '64626131-7065-4572-8000-6c6f63616c01',
  outbox: '64626131-7065-4572-8000-6c6f63616c02'
});

/**
 * A JSON value as Bluetooth LE chunks: JSON ‖ CRC-16, cut to fit `mtu`, each piece prefixed with
 * u16 seq · u16 index · u16 count (big-endian). `seq` numbers the messages of one connection.
 */
export function bleChunks(value, { mtu = 23, seq = 0 } = {}) {
  const text = asciiJson(value);
  if (text.length > LOCAL_MAX_LENGTH) fail(`At most ${LOCAL_MAX_LENGTH} characters can be sent this way`);
  const size = mtu - 9; // 3 for ATT, 6 for the prefix
  if (!(size >= 1)) fail('The MTU must be at least 23');
  const json = new TextEncoder().encode(text); const crc = crc16(json);
  const bytes = new Uint8Array([...json, crc >> 8, crc & 255]); const count = Math.ceil(bytes.length / size);
  return Array.from({ length: count }, (_, i) => new Uint8Array([seq >> 8 & 255, seq & 255, i >> 8, i & 255, count >> 8, count & 255, ...bytes.subarray(i * size, (i + 1) * size)]));
}

/** Puts chunks back together. add(bytes) answers undefined until a message is whole, then its value. */
export function createBleReader() {
  let current = null;
  return {
    add(chunk) {
      const bytes = new Uint8Array(chunk);
      if (bytes.length < 7) fail('A chunk is too short');
      const [seq, index, count] = [0, 2, 4].map(i => bytes[i] << 8 | bytes[i + 1]);
      if (index >= count) fail('A chunk is out of range');
      if (current?.seq !== seq || current.count !== count) current = { seq, count, parts: new Map(), size: 0 };
      if (!current.parts.has(index)) { current.parts.set(index, bytes.subarray(6)); current.size += bytes.length - 6; }
      if (current.size > LOCAL_MAX_LENGTH + 2) { current = null; fail('The message is too long'); }
      if (current.parts.size < count) return undefined;
      const all = new Uint8Array(current.size); let at = 0;
      for (let i = 0; i < count; i++) { const part = current.parts.get(i); all.set(part, at); at += part.length; }
      current = null;
      const json = all.subarray(0, -2);
      if (crc16(json) !== (all[all.length - 2] << 8 | all[all.length - 1])) fail('A message arrived damaged');
      try { return JSON.parse(new TextDecoder().decode(json)); } catch { return fail('A message is not JSON'); }
    }
  };
}
