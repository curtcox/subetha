/** What a site's request says before anything is verified: where it came from, and its credential. */

/**
 * Read Cloudflare's request.cf (when present) into a network location. The client address comes
 * from the CF-Connecting-IP header only where Cloudflare set it: on Cloudflare Workers, whose
 * requests carry `request.cf`, or when the caller says a proxy it trusts sets the header
 * (`trustProxyHeaders`). Anywhere else a client could send the header itself and pass an address
 * rule, so it is ignored; pass the socket's address as check.location.network.ip instead.
 */
export function networkLocation(request, { trustProxyHeaders = false } = {}) {
  const onCloudflare = request.cf !== null && typeof request.cf === 'object';
  const cf = onCloudflare ? request.cf : {};
  const ip = (onCloudflare || trustProxyHeaders === true) ? request.headers.get('CF-Connecting-IP') || undefined : undefined;
  const lat = cf.latitude !== undefined ? Number(cf.latitude) : undefined;
  const lon = cf.longitude !== undefined ? Number(cf.longitude) : undefined;
  if (!cf.country && !ip && lat === undefined) return undefined;
  return { country: cf.country, region: cf.country && cf.regionCode ? `${cf.country}-${cf.regionCode}` : undefined, lat, lon, ip };
}

/** Pull the credential and proof out of request headers. */
export function credentialFromRequest(request) {
  const auth = (request.headers.get('Authorization') || '').trim();
  const space = auth.indexOf(' ');
  const scheme = space > 0 ? auth.slice(0, space).toLowerCase() : '';
  const value = space > 0 ? auth.slice(space + 1).trim() : '';
  // HTTP authentication schemes are case-insensitive (RFC 9110 §11.1).
  if (scheme === 'dba') return { kind: 'device', credential: value, proof: request.headers.get('DPoP') || undefined };
  if (scheme === 'bearer') {
    const token = value;
    // Only DBA access tokens are claimed here; other bearer tokens belong to the site.
    try {
      const part = i => JSON.parse(atob(token.split('.')[i].replaceAll('-', '+').replaceAll('_', '/')));
      const header = part(0);
      if (header.typ === 'dba-access+jwt') return { kind: 'access', credential: token };
      // at+jwt is a common type; only DBA's connector tokens (svc "connector") are claimed.
      if (header.typ === 'at+jwt' && part(1).svc === 'connector') return { kind: 'connector', credential: token };
    } catch { /* not ours */ }
  }
  return null;
}
