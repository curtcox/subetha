/**
 * Share links (todo/interactive_docs.md §5.4): edited cells compressed into the URL fragment, so
 * they are never sent to a server. A page opened from one shows a banner and loads nothing into
 * the editor until the reader asks.
 */
const b64u = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));

async function pipe(bytes, stream) {
  const response = new Response(new Blob([bytes]).stream().pipeThrough(stream));
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * Encode edits for a fragment.
 * @param {string} exampleId
 * @param {Record<number, string>} cells cell index → edited source
 * @returns {Promise<string>} the fragment value (without "#edits=")
 */
export async function encodeShare(exampleId, cells) {
  const json = new TextEncoder().encode(JSON.stringify({ v: 1, id: exampleId, cells }));
  return b64u(await pipe(json, new CompressionStream('deflate-raw')));
}

/**
 * Decode a fragment value. Refuses anything that is not for this example or is too large.
 * @returns {Promise<Record<number, string> | null>}
 */
export async function decodeShare(value, exampleId) {
  try {
    if (value.length > 60000) return null;
    const data = JSON.parse(new TextDecoder().decode(await pipe(unb64u(value), new DecompressionStream('deflate-raw'))));
    if (data?.v !== 1 || data.id !== exampleId || typeof data.cells !== 'object' || !data.cells) return null;
    const cells = {};
    for (const [index, source] of Object.entries(data.cells)) if (/^\d{1,3}$/.test(index) && typeof source === 'string' && source.length < 20000) cells[index] = source;
    return cells;
  } catch { return null; }
}
