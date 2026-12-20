// The client certificate of an mTLS request, for CA-bound connector tokens (verifier.js).

/**
 * Read Cloudflare's validated mTLS client certificate metadata from `request.cf.tlsClientAuth`
 * (VX6/OA1 §6.3). Returns null unless a client certificate was both presented and verified.
 */
export function clientCertFromRequest(request) {
  const tls = request?.cf?.tlsClientAuth;
  if (!tls || tls.certPresented !== '1' || tls.certVerified !== 'SUCCESS') return null;
  return {
    verified: true,
    issuer_ski: tls.certIssuerSKI || undefined,
    issuer_dn: tls.certIssuerDN || undefined,
    fingerprint_sha256: tls.certFingerprintSHA256 || undefined,
    subject_dn: tls.certSubjectDN || undefined
  };
}

/**
 * Does a verified mTLS client certificate match a connector token's `cnf.ca` binding?
 * Matches `ca` or `issuer_ski` case-insensitively (hex SKI/fingerprint), or `issuer_dn` exactly.
 */
export function clientCertMatchesCa(cert, expectedCa) {
  if (!cert || cert.verified !== true || typeof expectedCa !== 'string' || !expectedCa) return false;
  const norm = s => typeof s === 'string' ? s.trim().toLowerCase() : '';
  const want = expectedCa.trim();
  const wantLower = want.toLowerCase();
  if (cert.ca && norm(cert.ca) === wantLower) return true;
  if (cert.issuer_ski && norm(cert.issuer_ski) === wantLower) return true;
  if (cert.issuer_dn && cert.issuer_dn === want) return true;
  return false;
}
