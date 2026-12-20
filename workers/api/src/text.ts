const encoder = new TextEncoder();

/** Keep the longest prefix that fits in the byte budget without splitting a code point. */
export function truncateUtf8(text: string, maxBytes: number, suffix = ""): string {
  const bytes = new Uint8Array(maxBytes);
  const { read } = encoder.encodeInto(text, bytes);
  if (read === text.length) return text;
  const suffixBytes = encoder.encode(suffix).length;
  if (suffixBytes === 0 || suffixBytes > maxBytes) return text.slice(0, read);
  const prefix = encoder.encodeInto(text, bytes.subarray(0, maxBytes - suffixBytes));
  return text.slice(0, prefix.read) + suffix;
}
